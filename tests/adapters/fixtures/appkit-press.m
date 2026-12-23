// The test app for native-view-unload-live.test.js: one window with a row of
// controls, far off the screen. A signal presses the button a view part put
// there, in the process, so it needs nobody logged in. All it says is on stdout.
//   SIGUSR1  press it        SIGUSR2  say how many views the row holds
#import <AppKit/AppKit.h>

static NSView *named(NSView *v, NSString *part) {
  if ([v.identifier containsString:part]) return v;
  for (NSView *k in v.subviews) { NSView *hit = named(k, part); if (hit) return hit; }
  return nil;
}
static void say(NSString *s) { printf("%s\n", s.UTF8String); fflush(stdout); }
static dispatch_source_t on(int sig, void (^fn)(void)) {
  signal(sig, SIG_IGN);
  dispatch_source_t s = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, sig, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(s, fn);
  dispatch_resume(s);
  return s;
}

int main(void) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
    NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(-4000, -4000, 400, 200) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
    NSStackView *row = [NSStackView stackViewWithViews:@[[NSButton buttonWithTitle:@"Archive" target:nil action:nil]]];
    row.identifier = @"toolbar";
    win.contentView = row;
    [win orderFrontRegardless];
    dispatch_source_t press = on(SIGUSR1, ^{ NSButton *b = (NSButton *)named(row, @"press"); [b performClick:nil]; say(b ? @"PRESSED" : @"NO BUTTON"); });
    dispatch_source_t look = on(SIGUSR2, ^{ say([NSString stringWithFormat:@"VIEWS %lu", (unsigned long)row.arrangedSubviews.count]); });
    say(@"READY");
    [app run];
    (void)press; (void)look;
  }
  return 0;
}
