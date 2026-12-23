// The test app for native-view-unload-live.test.js: one window with a row of
// controls, far off the screen. It does what stdin says, one command a line,
// on its main thread and in the process, so it needs nobody logged in:
//   press      press the button a view part put there
//   look       say how many views the row and the title bar hold
//   block N    keep the main thread busy for N seconds
//   close      close the dialog a press opened
//   race       press as Morse's script begins to end (see class_replaceMethod)
//   exit       quit
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <dlfcn.h>
#define FOR_MORSE __attribute__((visibility("default"), used))

static NSWindow *win;
static NSStackView *row;
static NSPanel *panel;
static volatile int race;

static void say(NSString *s) { printf("%s\n", s.UTF8String); fflush(stdout); }
static NSView *named(NSView *v, NSString *part) {
  if ([v.identifier containsString:part]) return v;
  for (NSView *k in v.subviews) { NSView *hit = named(k, part); if (hit) return hit; }
  return nil;
}
static void press(void) {
  NSButton *b = (NSButton *)named(row, @"press");
  for (NSTitlebarAccessoryViewController *bar in win.titlebarAccessoryViewControllers) if (!b) b = (NSButton *)named(bar.view, @"press");
  say(b ? @"PRESS" : @"NO BUTTON");
  if (b) [NSApp sendAction:b.action to:b.target from:b];
}
static void onMain(void (^fn)(void)) { CFRunLoopPerformBlock(CFRunLoopGetMain(), kCFRunLoopCommonModes, fn); CFRunLoopWakeUp(CFRunLoopGetMain()); }

// What a press calls: a dialog, or something slow that leaves the main thread work of the app's own.
FOR_MORSE void press_dialog(void) { say(@"DIALOG"); [NSApp runModalForWindow:panel]; say(@"CLOSED"); }
FOR_MORSE void press_slow(void) { usleep(600000); dispatch_async(dispatch_get_main_queue(), ^{ usleep(1200000); say(@"OWN WORK"); }); }

// Morse's script calls this first as it ends, and finds the app's before the
// system's. Held up for a moment, so that a press comes in just then.
FOR_MORSE IMP class_replaceMethod(Class c, SEL s, IMP i, const char *types) {
  if (race) { race = 0; onMain(^{ press(); }); usleep(300000); }
  return ((IMP (*)(Class, SEL, IMP, const char *))dlsym(RTLD_NEXT, "class_replaceMethod"))(c, s, i, types);
}

static void run(NSString *line) {
  if ([line isEqual:@"press"]) press();
  else if ([line isEqual:@"look"]) say([NSString stringWithFormat:@"VIEWS %lu", (unsigned long)(row.arrangedSubviews.count + win.titlebarAccessoryViewControllers.count)]);
  else if ([line hasPrefix:@"block "]) { say(@"BLOCKED"); sleep([line substringFromIndex:6].intValue); say(@"FREE"); }
  else if ([line isEqual:@"close"]) [NSApp stopModal];
  else if ([line isEqual:@"race"]) { race = 1; say(@"ARMED"); }
  else if ([line isEqual:@"exit"]) exit(0);
}

int main(void) {
  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];
    win = [[NSWindow alloc] initWithContentRect:NSMakeRect(-4000, -4000, 400, 200) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
    panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(-4000, -4000, 200, 100) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
    row = [NSStackView stackViewWithViews:@[[NSButton buttonWithTitle:@"Archive" target:nil action:nil]]];
    row.identifier = @"toolbar";
    win.contentView = row;
    [win orderFrontRegardless];
    [NSThread detachNewThreadWithBlock:^{
      char b[100];
      while (fgets(b, sizeof b, stdin)) { NSString *line = [@(b) stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet]; onMain(^{ run(line); }); }
      _exit(0); // the test is gone
    }];
    say(@"READY");
    [app run];
  }
  return 0;
}
