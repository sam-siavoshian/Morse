//! macOS: AppKit through objc2.

use super::{on_main, Top};
use crate::dip::{Display, Rect};
use crate::hlog;
use base64::Engine;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, ProtocolObject, Sel};
use objc2::{define_class, msg_send, sel, AnyThread, ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, Message};
use objc2_app_kit::{
    NSAlert, NSApplication, NSApplicationActivationOptions, NSApplicationActivationPolicy, NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation, NSEvent, NSGraphicsContext,
    NSImage, NSPanel, NSPasteboard, NSPasteboardTypeString, NSResponder, NSRunningApplication, NSScreen, NSTrackingArea, NSTrackingAreaOptions, NSView,
    NSWindow, NSWindowCollectionBehavior, NSWindowStyleMask, NSWorkspace,
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, WebviewWindow};

const SCREEN_SAVER_LEVEL: isize = 1000; // NSScreenSaverWindowLevel
const FLOATING_LEVEL: isize = 3; // NSFloatingWindowLevel
const NORMAL_LEVEL: isize = 0;

fn ns_window(w: &WebviewWindow) -> Option<&'static NSWindow> {
    let p = w.ns_window().ok()?;
    // SAFETY: Tauri hands out the window's own NSWindow, alive while the window is.
    (!p.is_null()).then(|| unsafe { &*(p as *const NSWindow) })
}

/// Each window's NSWindow, held from when the window is made until Tauri has
/// handled its Destroyed event. tao names a window by its NSWindow's address,
/// and Tauri finds a window's events by that name. Closing a window frees its
/// NSWindow before its Destroyed event is handled; a window made in that gap
/// (the shell closing one window and opening the next) could be given the
/// same address, and the old window's Destroyed was then taken for the new
/// one: Tauri dropped the new window's web view, so its page never loaded and
/// the shell never heard did-finish-load or ready-to-show. Held, the address
/// can't be handed out again until the old window's events are done.
static KEPT: super::Keep<usize> = super::Keep::new();

pub fn keep_window(w: &WebviewWindow) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        let Some(nw) = ns_window(&w) else { return };
        let p = Retained::into_raw(nw.retain()) as usize;
        if let Some(old) = KEPT.hold(w.label(), p) {
            release(old);
        }
    });
}

/// The window's Destroyed event was handled (main thread): its NSWindow may go.
pub fn window_gone(label: &str) {
    if let Some(p) = KEPT.take(label) {
        release(p);
    }
}

fn release(p: usize) {
    // SAFETY: a pointer from Retained::into_raw in keep_window, which KEPT
    // hands back once; released on the main thread (keep_window's on_main or
    // the Destroyed event).
    drop(unsafe { Retained::from_raw(p as *mut NSWindow) });
}

fn primary_height(mtm: MainThreadMarker) -> f64 {
    NSScreen::screens(mtm).firstObject().map(|s| s.frame().size.height).unwrap_or(0.0)
}

/// Flip an AppKit rect (origin bottom-left of the primary screen) to
/// Electron's (top-left).
fn flip(r: NSRect, h: f64) -> Rect {
    Rect::new(r.origin.x, h - (r.origin.y + r.size.height), r.size.width, r.size.height)
}

pub fn set_win_bounds(w: &WebviewWindow, r: Rect) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        if let Some(nw) = ns_window(&w) {
            place(nw, r, primary_height(mtm));
        }
    });
}

/// The size, then where its top-left goes. A new size keeps the top edge of a
/// window on screen but the bottom edge of a hidden one, so a window moved
/// first and sized after, before it was shown, ended up too low.
fn place(nw: &NSWindow, r: Rect, primary_height: f64) {
    nw.setContentSize(NSSize::new(r.width.max(1.0), r.height.max(1.0)));
    nw.setFrameTopLeftPoint(NSPoint::new(r.x, primary_height - r.y));
}

/// The pointer in points from the primary display's top-left (main thread).
pub fn cursor_main(mtm: MainThreadMarker) -> (f64, f64) {
    let p: NSPoint = NSEvent::mouseLocation();
    (p.x, primary_height(mtm) - p.y)
}

pub fn cursor(app: &AppHandle) -> (f64, f64) {
    on_main(app, || MainThreadMarker::new().map(cursor_main).unwrap_or((0.0, 0.0))).unwrap_or((0.0, 0.0))
}

fn screen_list(mtm: MainThreadMarker) -> Vec<Display> {
    let screens = NSScreen::screens(mtm);
    let h = primary_height(mtm);
    let key = NSString::from_str("NSScreenNumber");
    screens
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let desc = s.deviceDescription();
            let id = desc.objectForKey(&key).and_then(|o| o.downcast::<NSNumber>().ok()).map(|n| n.unsignedIntValue()).unwrap_or(i as u32 + 1);
            let scale = s.backingScaleFactor();
            let bounds = flip(s.frame(), h);
            Display {
                id,
                pixel: Rect::new(bounds.x * scale, bounds.y * scale, bounds.width * scale, bounds.height * scale),
                scale,
                primary: i == 0,
                bounds,
                work: flip(s.visibleFrame(), h),
            }
        })
        .collect()
}

pub fn displays(app: &AppHandle) -> serde_json::Value {
    let list = on_main(app, || MainThreadMarker::new().map(screen_list).unwrap_or_default()).unwrap_or_default();
    // Bounds are already points: no pixelBounds, so the shell converts nothing.
    serde_json::Value::Array(list.iter().map(|d| super::display_json(d, false)).collect())
}

/// Level and Spaces, as Electron's setAlwaysOnTop / setVisibleOnAllWorkspaces
/// ({ visibleOnFullScreen: true }) set them.
pub fn style(w: &WebviewWindow, top: Top, all_workspaces: bool, focusable: bool) {
    // The web view never paints a background of its own: the page (or the
    // window's backgroundColor) does. Wry turns it off only for transparent
    // windows or ones given a colour. Tab moving to buttons and links
    // (tabFocusesLinks) wry already sets on every web view.
    let _ = w.with_webview(|wv| {
        let no = NSNumber::numberWithBool(false);
        // SAFETY: the window's own WKWebView, on the main thread (with_webview).
        // drawsBackground is the KVC key wry itself uses for this.
        unsafe {
            let view = &*(wv.inner() as *const NSView);
            let _: () = msg_send![view, setValue: &*no, forKey: &*NSString::from_str("drawsBackground")];
            if let Some(mtm) = MainThreadMarker::new() {
                track_pointer_always(view, mtm);
            }
        }
    });
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        let Some(nw) = ns_window(&w) else { return };
        nw.setLevel(match top {
            Top::ScreenSaver => SCREEN_SAVER_LEVEL,
            Top::Floating => FLOATING_LEVEL,
            Top::No => NORMAL_LEVEL,
        });
        if all_workspaces {
            // As Electron's visibleOnFullScreen: on every Space, over other
            // apps' fullscreen Spaces too. For an app in the Dock (init) macOS
            // allows that only for a non-activating panel, which the window
            // was made as (window_init): shown and typed into without making
            // Morse the active app, which would take the person off the
            // fullscreen Space to the desktop.
            nw.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            nw.setCanHide(false);
            style_panel(nw, focusable);
        }
    });
}

// ---- panels ------------------------------------------------------------------
// The overlay and the parts windows are Tauri windows made as an NSPanel
// subclass: a panel with the non-activating style is what macOS shows over
// another app's fullscreen Space. tao makes only its own window class
// (TaoWindow), so the window's class is changed between its alloc and its
// init (window_init), the one moment nothing watches it yet. It is never
// changed again: AppKit and WebKit watch a window from its init on (key-value
// observing), a watch is filed under the class the window had when it began,
// and ending it once the class is another one throws. That ended Morse as it
// closed its windows, on the way into an update too.

define_class!(
    #[unsafe(super(NSPanel, NSWindow, NSResponder, NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "MorsePanel"]
    struct Panel;

    impl Panel {
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key(&self) -> bool {
            !NOT_FOCUSABLE.lock().unwrap_or_else(|e| e.into_inner()).contains(&(self as *const Panel as usize))
        }
        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main(&self) -> bool {
            false
        }
    }
);

/// The panels win.setFocusable(false) applies to, by address (TaoWindow keeps
/// this in itself, where a panel can't read it).
static NOT_FOCUSABLE: std::sync::Mutex<Vec<usize>> = std::sync::Mutex::new(Vec::new());

fn set_focusable(nw: &NSWindow, focusable: bool) {
    let at = nw as *const NSWindow as usize;
    let mut no = NOT_FOCUSABLE.lock().unwrap_or_else(|e| e.into_inner());
    no.retain(|p| *p != at);
    if !focusable {
        no.push(at);
    }
}

/// A panel, whether or not something watches it: macOS gives a watched object
/// a hidden subclass of its class.
fn is_panel(nw: &NSWindow) -> bool {
    let mut c: Option<&AnyClass> = Some(nw.class());
    while let Some(cls) = c {
        if std::ptr::eq(cls, Panel::class()) {
            return true;
        }
        c = cls.superclass();
    }
    false
}

unsafe extern "C" {
    fn object_setClass(obj: *mut AnyObject, cls: *const AnyClass) -> *const AnyClass;
}

type WindowInit = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, NSRect, usize, usize, objc2::runtime::Bool) -> *mut AnyObject;
static WINDOW_INIT: std::sync::OnceLock<WindowInit> = std::sync::OnceLock::new();
static NEXT_IS_PANEL: AtomicBool = AtomicBool::new(false);

/// NSWindow's initWithContentRect:styleMask:backing:defer:, with the next
/// TaoWindow made a Panel when next_window_is_panel asked for it.
unsafe extern "C-unwind" fn window_init(this: *mut AnyObject, cmd: Sel, rect: NSRect, mask: usize, backing: usize, defer: objc2::runtime::Bool) -> *mut AnyObject {
    // SAFETY: AppKit calls this with an allocated window, on the main thread.
    unsafe {
        let cls = (*this).class();
        if cls.name() == c"TaoWindow" && NEXT_IS_PANEL.swap(false, Ordering::SeqCst) {
            // The new class adds no instance variables, and neither does
            // NSPanel, so the memory tao allocated fits it.
            if Panel::class().instance_size() <= cls.instance_size() {
                object_setClass(this, Panel::class());
            } else {
                hlog!("a panel is bigger than a window here: not made a panel");
            }
        }
        match WINDOW_INIT.get() {
            Some(init) => init(this, cmd, rect, mask, backing, defer),
            None => std::ptr::null_mut(),
        }
    }
}

/// Asked just before a window is made (on) and again once it is (off): that
/// window is a panel from its start.
pub fn next_window_is_panel(on: bool) {
    static HOOK: std::sync::Once = std::sync::Once::new();
    if on {
        HOOK.call_once(|| {
            let sel = sel!(initWithContentRect:styleMask:backing:defer:);
            let Some(m) = NSWindow::class().instance_method(sel) else {
                hlog!("no window init to hook: no window is made a panel");
                return;
            };
            // SAFETY: the method's own signature (NSRect, two NSUIntegers,
            // BOOL, returning id). The original is kept first, so window_init
            // always has it to call.
            unsafe {
                let _ = WINDOW_INIT.set(std::mem::transmute::<objc2::runtime::Imp, WindowInit>(m.implementation()));
                m.set_implementation(std::mem::transmute::<WindowInit, objc2::runtime::Imp>(window_init));
            }
        });
    }
    NEXT_IS_PANEL.store(on, Ordering::SeqCst);
}

fn style_panel(nw: &NSWindow, focusable: bool) {
    if !is_panel(nw) {
        hlog!("a window wasn't made a panel; it stays a window");
        return;
    }
    set_focusable(nw, focusable);
    let mask = nw.styleMask() | NSWindowStyleMask::NonactivatingPanel;
    // Added to the window's own style, never replacing it (replacing it can
    // raise, and an exception can't cross into Rust).
    if objc2::exception::catch(std::panic::AssertUnwindSafe(|| nw.setStyleMask(mask))).is_err() {
        hlog!("couldn't give a panel the non-activating style");
        return;
    }
    // SAFETY: NSPanel's own methods, on an NSPanel subclass, main thread.
    // _setPreventsActivation: is the WindowServer side of the style above,
    // which NSPanel sets only when made with it (not when it's added later).
    unsafe {
        let _: () = msg_send![nw, setBecomesKeyOnlyIfNeeded: false];
        let sel = sel!(_setPreventsActivation:);
        let responds: bool = msg_send![nw, respondsToSelector: sel];
        if responds {
            let _: () = msg_send![nw, _setPreventsActivation: true];
        }
    }
    // A panel hides when its app stops being the active one: Morse's never.
    nw.setHidesOnDeactivate(false);
}

/// win.setFocusable on macOS: a panel answers canBecomeKeyWindow itself.
pub fn panel_focusable(w: &WebviewWindow, focusable: bool) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        if let Some(nw) = ns_window(&w).filter(|nw| is_panel(nw)) {
            if !focusable && nw.isKeyWindow() {
                nw.resignKeyWindow();
            }
            set_focusable(nw, focusable);
        }
    });
}

/// Just before a window is destroyed: another window may get its address.
pub fn before_destroy(w: &WebviewWindow) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        if let Some(nw) = ns_window(&w) {
            set_focusable(nw, true);
        }
    });
}

/// In front, without making Morse the active app.
pub fn show_inactive(w: &WebviewWindow) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        if let Some(nw) = ns_window(&w) {
            nw.orderFrontRegardless();
        }
    });
}

/// Key window and the active app. A panel (style_panel) becomes the key window
/// without making Morse the active app: the app in front stays in front, on
/// its fullscreen Space too, and the keys typed go to the panel.
pub fn focus(w: &WebviewWindow) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let Some(nw) = ns_window(&w) else { return };
        if is_panel(nw) {
            nw.orderFrontRegardless();
            nw.makeKeyWindow();
            return;
        }
        #[allow(deprecated)]
        NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        nw.makeKeyAndOrderFront(None);
    });
}

/// Electron's blur on macOS: behind the other windows.
pub fn blur(w: &WebviewWindow) {
    let w = w.clone();
    let app = w.app_handle().clone();
    on_main(&app, move || {
        if let Some(nw) = ns_window(&w) {
            nw.orderBack(None);
        }
    });
}

/// No window shapes on macOS (as in Electron): the shell uses click-through.
pub fn set_shape(_w: &WebviewWindow, _rects: &[Rect]) {}

pub fn clipboard_write(app: &AppHandle, text: &str) -> Result<(), String> {
    let text = text.to_string();
    on_main(app, move || {
        let pb = NSPasteboard::generalPasteboard();
        pb.clearContents();
        // SAFETY: a constant AppKit exports.
        pb.setString_forType(&NSString::from_str(&text), unsafe { NSPasteboardTypeString })
    })
    .filter(|ok| *ok)
    .map(|_| ())
    .ok_or_else(|| "couldn't copy".into())
}

// ---- notifications -----------------------------------------------------------

// ---------------------------------------------------------------- pointer

// WKWebView follows the pointer only while its window is the key window
// (NSTrackingActiveInKeyWindow); Chromium, and so Electron, always. Morse's
// overlay is shown without becoming key: with only WebKit's tracking, a page
// that took the pointer over its panel would never see it leave, and would go
// on taking every click on the screen. So each web view gets a second tracking
// area, active always, that hands the moves on while its window isn't key
// (when it is, WebKit's own area does it).

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "MorsePointerRelay"]
    #[ivars = objc2::rc::Weak<NSView>]
    struct PointerRelay;

    impl PointerRelay {
        #[unsafe(method(mouseMoved:))]
        fn mouse_moved(&self, e: &NSEvent) {
            if let Some(v) = self.target() {
                // SAFETY: an NSResponder method, with the event AppKit gave.
                unsafe { let _: () = msg_send![&*v, mouseMoved: e]; }
            }
        }
        #[unsafe(method(mouseEntered:))]
        fn mouse_entered(&self, e: &NSEvent) {
            if let Some(v) = self.target() {
                // SAFETY: as above.
                unsafe { let _: () = msg_send![&*v, mouseEntered: e]; }
            }
        }
        #[unsafe(method(mouseExited:))]
        fn mouse_exited(&self, e: &NSEvent) {
            if let Some(v) = self.target() {
                // SAFETY: as above.
                unsafe { let _: () = msg_send![&*v, mouseExited: e]; }
            }
        }
    }
);

impl PointerRelay {
    /// The web view, unless its window is key (WebKit's own tracking then).
    fn target(&self) -> Option<Retained<NSView>> {
        let v = self.ivars().load()?;
        let key = v.window().is_some_and(|w| w.isKeyWindow());
        (!key).then_some(v)
    }
}

unsafe extern "C" {
    fn objc_setAssociatedObject(object: *const AnyObject, key: *const std::ffi::c_void, value: *const AnyObject, policy: usize);
    fn objc_getAssociatedObject(object: *const AnyObject, key: *const std::ffi::c_void) -> *const AnyObject;
}
static RELAY_KEY: u8 = 0;
const OBJC_ASSOCIATION_RETAIN_NONATOMIC: usize = 1;

fn track_pointer_always(view: &NSView, mtm: MainThreadMarker) {
    let key = &RELAY_KEY as *const u8 as *const std::ffi::c_void;
    let obj = view as *const NSView as *const AnyObject;
    // SAFETY: plain Objective-C runtime calls on a live view; the view keeps
    // the relay (a tracking area doesn't retain its owner) for as long as it lives.
    unsafe {
        if !objc_getAssociatedObject(obj, key).is_null() {
            return;
        }
        let relay = PointerRelay::alloc(mtm).set_ivars(objc2::rc::Weak::from(view));
        let relay: Retained<PointerRelay> = msg_send![super(relay), init];
        let opts = NSTrackingAreaOptions::MouseMoved
            | NSTrackingAreaOptions::MouseEnteredAndExited
            | NSTrackingAreaOptions::ActiveAlways
            | NSTrackingAreaOptions::InVisibleRect;
        let area = NSTrackingArea::initWithRect_options_owner_userInfo(NSTrackingArea::alloc(), NSRect::ZERO, opts, Some(&relay), None);
        view.addTrackingArea(&area);
        objc_setAssociatedObject(obj, key, Retained::as_ptr(&relay) as *const AnyObject, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "MorseNotificationDelegate"]
    struct NoteDelegate;

    unsafe impl NSObjectProtocol for NoteDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for NoteDelegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(&self, _c: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &block2::DynBlock<dyn Fn()>) {
            let id = response.notification().request().identifier().to_string();
            if let Some(h) = crate::host::get() {
                h.emit("notify.click", serde_json::json!({ "id": id }));
            }
            done.call(());
        }

        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(&self, _c: &UNUserNotificationCenter, _n: &UNNotification, done: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            // Shown while Morse is the active app too, as Electron's were.
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Sound,));
        }
    }
);

static NOTES_READY: AtomicBool = AtomicBool::new(false);

/// UserNotifications works only inside a bundle with an identifier (not in
/// `cargo run`): then notifications are logged instead.
fn bundled() -> bool {
    let b = objc2_foundation::NSBundle::mainBundle();
    b.bundleIdentifier().is_some() && b.bundlePath().to_string().ends_with(".app")
}

fn notes_setup(mtm: MainThreadMarker) {
    if !bundled() || NOTES_READY.swap(true, Ordering::SeqCst) {
        return;
    }
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let delegate: Retained<NoteDelegate> = unsafe { msg_send![NoteDelegate::alloc(mtm), init] };
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center holds its delegate weakly: keep ours for the app's life.
    std::mem::forget(delegate);
    let done = block2::RcBlock::new(|granted: objc2::runtime::Bool, _e: *mut objc2_foundation::NSError| {
        if !granted.as_bool() {
            hlog!("notifications: not allowed in System Settings");
        }
    });
    center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &done);
}

pub fn notify(app: &AppHandle, id: String, title: String, body: String, silent: bool) {
    let _ = app.run_on_main_thread(move || {
        if !NOTES_READY.load(Ordering::SeqCst) {
            hlog!("notification (not shown outside an app bundle): {title}");
            return;
        }
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&title));
        content.setBody(&NSString::from_str(&body));
        if !silent {
            content.setSound(Some(&UNNotificationSound::defaultSound()));
        }
        let req = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&id), &content, None);
        let done = block2::RcBlock::new(|e: *mut objc2_foundation::NSError| {
            if !e.is_null() {
                hlog!("notification: {}", unsafe { &*e }.localizedDescription());
            }
        });
        UNUserNotificationCenter::currentNotificationCenter().addNotificationRequest_withCompletionHandler(&req, Some(&done));
    });
}

// ---- file icons, PNGs --------------------------------------------------------

/// An NSImage drawn at `pw` x `ph` pixels, as a PNG (alpha kept).
pub fn png_of(image: &NSImage, pw: usize, ph: usize) -> Option<Vec<u8>> {
    if pw == 0 || ph == 0 || pw > 16384 || ph > 16384 {
        return None;
    }
    let space = unsafe { objc2_app_kit::NSDeviceRGBColorSpace };
    let rep = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(),
            std::ptr::null_mut(),
            pw as isize,
            ph as isize,
            8,
            4,
            true,
            false,
            space,
            0,
            0,
        )
    }?;
    rep.setSize(NSSize::new(pw as f64, ph as f64));
    let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
    NSGraphicsContext::saveGraphicsState_class();
    NSGraphicsContext::setCurrentContext(Some(&ctx));
    let r = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(pw as f64, ph as f64));
    image.drawInRect_fromRect_operation_fraction(r, NSRect::ZERO, NSCompositingOperation::Copy, 1.0);
    ctx.flushGraphics();
    NSGraphicsContext::restoreGraphicsState_class();
    let props = NSDictionary::new();
    let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
    Some(data.to_vec())
}

/// The app in front (NSWorkspace): its pid, its name as the Dock shows it, and
/// its bundle. Read before the overlay shows, so it is the person's app, not
/// Morse; microseconds, where asking System Events through osascript took a
/// quarter of a second on every press of the shortcut.
pub fn frontmost(app: &AppHandle) -> Option<super::Front> {
    on_main(app, || {
        let a = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        let pid = a.processIdentifier();
        let name = a.localizedName().map(|s| s.to_string());
        let path = a.bundleURL().and_then(|u| u.path()).map(|s| s.to_string());
        (pid > 0).then_some(super::Front { pid: pid as u32, name, path })
    })
    .flatten()
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> *mut NSArray<NSDictionary<NSString, AnyObject>>;
}
const ON_SCREEN_ONLY: u32 = 1 << 0; // kCGWindowListOptionOnScreenOnly
const EXCLUDE_DESKTOP: u32 = 1 << 4; // kCGWindowListExcludeDesktopElements

/// The app whose window is in front of all but Morse's own: the one the
/// person was in before Morse became the active app (a click on its Dock
/// icon). From the window list, front to back: the first ordinary window
/// (layer 0, not see-through) of another app in the Dock. Its pid, name and
/// bundle; with `activate`, that app is made the active one again. The window
/// list's pids, layers and alphas need no permission (its titles would).
pub fn app_behind(app: &AppHandle, activate: bool) -> Option<super::Front> {
    on_main(app, move || {
        let own = std::process::id() as isize;
        // SAFETY: a Copy function: the array is ours to release (from_raw).
        let list = unsafe { Retained::from_raw(CGWindowListCopyWindowInfo(ON_SCREEN_ONLY | EXCLUDE_DESKTOP, 0)) }?;
        let num = |d: &NSDictionary<NSString, AnyObject>, key: &str| {
            d.objectForKey(&NSString::from_str(key)).and_then(|o| o.downcast::<NSNumber>().ok())
        };
        for d in list.iter() {
            let (Some(layer), Some(pid)) = (num(&d, "kCGWindowLayer"), num(&d, "kCGWindowOwnerPID")) else { continue };
            if layer.integerValue() != 0 || pid.integerValue() == own || pid.integerValue() <= 0 {
                continue;
            }
            if num(&d, "kCGWindowAlpha").is_some_and(|a| a.doubleValue() <= 0.0) {
                continue;
            }
            let Some(ra) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid.integerValue() as libc::pid_t) else { continue };
            if ra.activationPolicy() != NSApplicationActivationPolicy::Regular {
                continue;
            }
            if activate {
                #[allow(deprecated)]
                ra.activateWithOptions(NSApplicationActivationOptions::empty());
            }
            let name = ra.localizedName().map(|s| s.to_string());
            let path = ra.bundleURL().and_then(|u| u.path()).map(|s| s.to_string());
            return Some(super::Front { pid: pid.integerValue() as u32, name, path });
        }
        None
    })
    .flatten()
}

/// Make the app with this pid the active one, its windows in front ("Show me"
/// takes the person to the app a change is in). false when no such app runs,
/// or it is one without windows of its own (a background agent).
pub fn activate_app(app: &AppHandle, pid: u32) -> bool {
    on_main(app, move || {
        let Some(ra) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid as libc::pid_t) else { return false };
        if ra.activationPolicy() == NSApplicationActivationPolicy::Prohibited {
            return false;
        }
        #[allow(deprecated)]
        ra.activateWithOptions(NSApplicationActivationOptions::empty())
    })
    .unwrap_or(false)
}

pub fn file_icon(app: &AppHandle, path: &str, size: u32) -> Option<String> {
    if !std::path::Path::new(path).is_absolute() || path.len() > 4096 {
        return None;
    }
    let path = path.to_string();
    let png = on_main(app, move || {
        let image = NSWorkspace::sharedWorkspace().iconForFile(&NSString::from_str(&path));
        {
            let px = size.clamp(16, 256) as usize;
            png_of(&image, px, px)
        }
    })??;
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png)))
}

// ---- login item ------------------------------------------------------------------

/// SMAppService, the same as Electron used for Morse (so the existing entry
/// carries over). macOS doesn't pass arguments to a login item; whether Morse
/// was opened at login comes from the launch's Apple event instead.
pub fn login_set(app: &AppHandle, open: bool, _args: &[String]) -> Result<(), String> {
    on_main(app, move || {
        use objc2_service_management::SMAppService;
        let svc = unsafe { SMAppService::mainAppService() };
        let r = if open { unsafe { svc.registerAndReturnError() } } else { unsafe { svc.unregisterAndReturnError() } };
        r.map_err(|e| e.localizedDescription().to_string())
    })
    .unwrap_or_else(|| Err("timed out".into()))
}

pub fn login_get(app: &AppHandle) -> (bool, ()) {
    let on = on_main(app, || {
        use objc2_service_management::{SMAppService, SMAppServiceStatus};
        (unsafe { SMAppService::mainAppService().status() }) == SMAppServiceStatus::Enabled
    });
    (on.unwrap_or(false), ())
}

/// Whether this launch is the login item's (call on the main thread while
/// the app finishes launching).
pub fn opened_at_login() -> bool {
    const K_AE_OPEN_APPLICATION: u32 = u32::from_be_bytes(*b"oapp");
    const KEY_AE_PROP_DATA: u32 = u32::from_be_bytes(*b"prdt");
    const KEY_AE_LAUNCHED_AS_LOGIN_ITEM: u32 = u32::from_be_bytes(*b"lgit");
    let mgr = objc2_foundation::NSAppleEventManager::sharedAppleEventManager();
    let Some(ev) = mgr.currentAppleEvent() else { return false };
    unsafe {
        let id: u32 = msg_send![&*ev, eventID];
        if id != K_AE_OPEN_APPLICATION {
            return false;
        }
        let prop: Option<Retained<AnyObject>> = msg_send![&*ev, paramDescriptorForKeyword: KEY_AE_PROP_DATA];
        match prop {
            Some(p) => {
                let code: u32 = msg_send![&*p, enumCodeValue];
                code == KEY_AE_LAUNCHED_AS_LOGIN_ITEM
            }
            None => false,
        }
    }
}

// ---- the Accessibility permission ------------------------------------------------

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> u8;
    fn AXIsProcessTrustedWithOptions(options: *const AnyObject) -> u8;
    static kAXTrustedCheckOptionPrompt: *const AnyObject;
}

/// System Settings › Privacy & Security › Accessibility.
const ACCESSIBILITY_SETTINGS: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/// Whether macOS lets Morse use other apps' buttons and menus (what Morse
/// runs counts as Morse's: launch.rs). `ask`, when it doesn't: macOS adds
/// Morse to the Accessibility list (it lists only an app that asked, which is
/// why a person looking there found no Morse), shows its own alert, and that
/// list opens. Nothing here can turn it on: the person does.
pub fn accessibility(app: &AppHandle, ask: bool) -> bool {
    // SAFETY: a plain C call with no arguments.
    if unsafe { AXIsProcessTrusted() } != 0 {
        return true;
    }
    if !ask {
        return false;
    }
    // SAFETY: kAXTrustedCheckOptionPrompt is a constant CFString, toll-free
    // bridged to NSString; the dictionary lives across the call.
    let trusted = unsafe {
        let key = &*(kAXTrustedCheckOptionPrompt as *const NSString);
        let yes = NSNumber::numberWithBool(true);
        let opts = NSDictionary::<NSString, NSNumber>::from_slices(&[key], &[&*yes]);
        AXIsProcessTrustedWithOptions(Retained::as_ptr(&opts) as *const AnyObject) != 0
    };
    if !trusted {
        if let Err(e) = open_url(app, ACCESSIBILITY_SETTINGS) {
            hlog!("accessibility settings: {e}");
        }
    }
    trusted
}

// ---- links, pids, errors, quitting ---------------------------------------------

pub fn open_url(app: &AppHandle, url: &str) -> Result<(), String> {
    let url = url.to_string();
    on_main(app, move || {
        let u = NSURL::URLWithString(&NSString::from_str(&url)).ok_or("not a link")?;
        if NSWorkspace::sharedWorkspace().openURL(&u) {
            Ok(())
        } else {
            Err("couldn't open the link".to_string())
        }
    })
    .unwrap_or_else(|| Err("timed out".into()))
}

/// The host, the shell, and each web view's WebContent process.
pub fn pids(h: &crate::host::Host) -> Vec<u32> {
    let mut out = vec![std::process::id()];
    out.extend(h.shell.pid());
    let labels: Vec<String> = crate::host::lock(&h.wins).values().map(|w| w.label.clone()).collect();
    for l in labels {
        let Some(w) = h.app.get_webview_window(&l) else { continue };
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let ok = w.with_webview(move |wv| {
            let view = wv.inner() as *mut AnyObject;
            let mut pid = 0i32;
            if !view.is_null() {
                // SAFETY: WKWebView's own (private) getter, called only if it answers to it.
                unsafe {
                    let sel = sel!(_webProcessIdentifier);
                    let responds: bool = msg_send![&*view, respondsToSelector: sel];
                    if responds {
                        pid = msg_send![&*view, _webProcessIdentifier];
                    }
                }
            }
            let _ = tx.send(pid);
        });
        if ok.is_ok() {
            if let Ok(pid) = rx.recv_timeout(std::time::Duration::from_secs(2)) {
                if pid > 0 {
                    out.push(pid as u32);
                }
            }
        }
    }
    out
}

/// A native error, then the caller quits.
pub fn fatal(app: &AppHandle, title: &str, msg: &str) {
    let (t, m) = (title.to_string(), msg.to_string());
    on_main(app, move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let a = NSAlert::new(mtm);
        a.setMessageText(&NSString::from_str(&t));
        a.setInformativeText(&NSString::from_str(&m));
        // A panel that hid when another app came forward would leave Morse
        // waiting where no one can see it.
        a.window().setHidesOnDeactivate(false);
        #[allow(deprecated)]
        NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        a.runModal();
    });
}

/// Set while macOS waits on Morse to finish quitting (applicationShouldTerminate
/// answered "later").
static TERMINATE_PENDING: AtomicBool = AtomicBool::new(false);
static ALLOW_TERMINATE: AtomicBool = AtomicBool::new(false);

/// The host's last step: let a pending OS quit go ahead, or exit.
pub fn finish_quit(app: &AppHandle, code: i32) {
    ALLOW_TERMINATE.store(true, Ordering::SeqCst);
    if TERMINATE_PENDING.swap(false, Ordering::SeqCst) {
        let _ = app.run_on_main_thread(|| {
            if let Some(mtm) = MainThreadMarker::new() {
                NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(true);
            }
        });
        // If the reply doesn't end the process, the exit below does.
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            app.exit(code);
        });
        return;
    }
    app.exit(code);
}

/// NSApplicationDelegate's applicationShouldTerminate:, added to tao's app
/// delegate: the dock's Quit, logging out and Cmd+Q ask the shell first.
extern "C-unwind" fn should_terminate(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
    const NOW: usize = 1;
    const LATER: usize = 2;
    if ALLOW_TERMINATE.load(Ordering::SeqCst) {
        return NOW;
    }
    let Some(h) = crate::host::get() else { return NOW };
    TERMINATE_PENDING.store(true, Ordering::SeqCst);
    if crate::shell::os_quit(h) {
        LATER
    } else {
        TERMINATE_PENDING.store(false, Ordering::SeqCst);
        ALLOW_TERMINATE.store(true, Ordering::SeqCst);
        NOW
    }
}

/// Once, on the main thread, when the app has launched.
pub fn init(_app: &AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    // In the Dock and Cmd-Tab, like any app: clicking it opens the overlay
    // over the app the person was in (the shell's "activate", app_behind).
    // Over another app's fullscreen Space macOS shows only panels of an app
    // in the Dock: the overlay and parts windows are made panels (window_init).
    NSApplication::sharedApplication(mtm).setActivationPolicy(NSApplicationActivationPolicy::Regular);
    notes_setup(mtm);
    let nsapp = NSApplication::sharedApplication(mtm);
    let Some(delegate) = nsapp.delegate() else {
        hlog!("no app delegate: quitting from the dock won't ask the shell first");
        return;
    };
    let obj: &AnyObject = ProtocolObject::as_ref(&*delegate);
    let cls: &AnyClass = obj.class();
    let sel = sel!(applicationShouldTerminate:);
    if cls.instance_method(sel).is_some() {
        hlog!("the app delegate already answers applicationShouldTerminate:");
        return;
    }
    // SAFETY: adds a method with the matching signature ("Q@:@": NSUInteger
    // return, self, _cmd, sender) to a class that lacks it.
    let added = unsafe {
        let imp: objc2::runtime::Imp = std::mem::transmute(should_terminate as extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize);
        objc2::ffi::class_addMethod(cls as *const AnyClass as *mut AnyClass, sel, imp, c"Q@:@".as_ptr())
    };
    if !added.as_bool() {
        hlog!("couldn't hook applicationShouldTerminate:");
    }
}

/// The WKWebView of a window, for the screenshot harness.
#[cfg_attr(not(feature = "shots"), allow(dead_code))]
pub fn image_from_ptr(p: *mut NSImage) -> Option<Retained<NSImage>> {
    unsafe { Retained::retain(p) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_app_kit::NSBackingStoreType;
    use objc2_foundation::NSObjectNSKeyValueObserverRegistration;
    use objc2_web_kit::{WKWebView, WKWebViewConfiguration};

    define_class!(
        // tao's window class, as far as window_init knows it.
        #[unsafe(super(NSWindow, NSResponder, NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "TaoWindow"]
        struct TestWindow;
    );

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "MorseTestWatcher"]
        struct Watcher;

        impl Watcher {
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn saw(&self, _: *mut NSString, _: *mut AnyObject, _: *mut AnyObject, _: *mut std::ffi::c_void) {}
        }
    );

    fn window(mtm: MainThreadMarker) -> Retained<NSWindow> {
        let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(300.0, 200.0));
        // SAFETY: NSWindow's designated initializer; released by Retained, not by close.
        unsafe {
            let w: Retained<TestWindow> = msg_send![TestWindow::alloc(mtm), initWithContentRect: rect, styleMask: NSWindowStyleMask::Borderless, backing: NSBackingStoreType::Buffered, defer: true];
            w.setReleasedWhenClosed(false);
            Retained::into_super(w)
        }
    }

    /// Everything Morse does with a panel, with something else starting to
    /// watch it on the way, as macOS does by itself: made, switched between
    /// taking the keyboard or not, closed, freed.
    fn panel_life(mtm: MainThreadMarker) {
        next_window_is_panel(true);
        objc2::rc::autoreleasepool(|_| {
            let nw = window(mtm);
            assert!(is_panel(&nw), "made a panel");
            let web = unsafe { WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), nw.frame(), &WKWebViewConfiguration::new(mtm)) };
            nw.contentView().unwrap().addSubview(&web);
            style_panel(&nw, false);
            assert!(!nw.canBecomeKeyWindow());
            let watcher: Retained<Watcher> = unsafe { msg_send![Watcher::alloc(), init] };
            let key = NSString::from_str("title");
            unsafe { nw.addObserver_forKeyPath_options_context(&watcher, &key, objc2_foundation::NSKeyValueObservingOptions::empty(), std::ptr::null_mut()) };
            assert!(is_panel(&nw), "still a panel while watched");
            set_focusable(&nw, true);
            assert!(nw.canBecomeKeyWindow() && !nw.canBecomeMainWindow());
            assert!(nw.styleMask().contains(NSWindowStyleMask::NonactivatingPanel) && !nw.hidesOnDeactivate());
            web.removeFromSuperview();
            unsafe { nw.removeObserver_forKeyPath(&watcher, &key) };
            nw.close();
        });
        next_window_is_panel(false);
        objc2::rc::autoreleasepool(|_| {
            let nw = window(mtm);
            assert!(!is_panel(&nw), "only the window asked for is a panel");
            nw.close();
        });
    }

    /// A window goes where it is put, whatever size it had, before it is shown.
    fn window_placed(mtm: MainThreadMarker) {
        let nw = window(mtm);
        for want in [Rect::new(372.0, 33.0, 384.0, 72.0), Rect::new(10.0, 120.0, 640.0, 400.0), Rect::new(10.0, 120.0, 200.0, 60.0)] {
            place(&nw, want, 982.0);
            let is = flip(nw.frame(), 982.0);
            assert_eq!((is.x, is.y, is.width, is.height), (want.x, want.y, want.width, want.height));
        }
        nw.close();
    }

    /// AppKit makes windows on the main thread only, which the test runner
    /// never gives a test. So a test starts this program again, and that one
    /// does the work here, before the runner's main: an uncaught exception
    /// ends it.
    extern "C" fn before_main() {
        let Some(which) = std::env::var_os("MORSE_PANEL_TEST") else { return };
        let mtm = MainThreadMarker::new().expect("the main thread");
        if which == "placed" {
            window_placed(mtm);
        } else {
            panel_life(mtm);
        }
        println!("done: {}", which.to_string_lossy());
        std::process::exit(0);
    }
    #[used]
    #[link_section = "__DATA,__mod_init_func"]
    static BEFORE_MAIN: extern "C" fn() = before_main;

    fn on_a_main_thread(which: &str) {
        let out = std::process::Command::new(std::env::current_exe().unwrap()).env("MORSE_PANEL_TEST", which).output().unwrap();
        let said = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success() && said.contains(&format!("done: {which}")), "{said}");
    }

    #[test]
    fn a_panel_closes_cleanly_when_something_else_watched_it() {
        on_a_main_thread("panel");
    }

    #[test]
    fn a_window_sized_before_it_is_shown_is_where_it_was_put() {
        on_a_main_thread("placed");
    }
}
