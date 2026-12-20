// A small GTK 3 app for the in-window view test (native-view-live.test.js):
// a window with a title, a toolbar box (named "toolbar") holding two buttons,
// and a list of messages. app_archive() is one of the app's own functions,
// exported so a view's button can call it the way Morse calls an app's code.
// SIGUSR1 presses the button named morse-*-save the way GTK would on a click,
// so the test can click without a mouse.
#include <gtk/gtk.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>

static volatile sig_atomic_t press = 0;
static GtkWidget *window;
static int archived = 0;

__attribute__((visibility("default"), noinline)) int app_archive(int n) {
  archived += n;
  printf("ARCHIVED %d total=%d\n", n, archived);
  fflush(stdout);
  return archived;
}

static GtkWidget *find(GtkWidget *w, const char *suffix) {
  const char *name = gtk_widget_get_name(w);
  if (name && strncmp(name, "morse-", 6) == 0 && strlen(name) > strlen(suffix) && strcmp(name + strlen(name) - strlen(suffix), suffix) == 0) return w;
  if (!GTK_IS_CONTAINER(w)) return NULL;
  GList *kids = gtk_container_get_children(GTK_CONTAINER(w)), *k;
  GtkWidget *hit = NULL;
  for (k = kids; k && !hit; k = k->next) hit = find(k->data, suffix);
  g_list_free(kids);
  return hit;
}

static gboolean tick(gpointer _) {
  if (press) {
    press = 0;
    GtkWidget *b = find(window, "-save");
    printf(b ? "PRESSED\n" : "NO BUTTON\n");
    fflush(stdout);
    if (b) gtk_button_clicked(GTK_BUTTON(b));
  }
  return G_SOURCE_CONTINUE;
}
static void on_usr1(int _) { press = 1; }

int main(int argc, char **argv) {
  gtk_init(&argc, &argv);
  window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title(GTK_WINDOW(window), "Notes");
  gtk_window_set_default_size(GTK_WINDOW(window), 640, 300);
  GtkWidget *outer = gtk_box_new(GTK_ORIENTATION_VERTICAL, 6);
  GtkWidget *toolbar = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 6);
  gtk_widget_set_name(toolbar, "toolbar");
  gtk_box_pack_start(GTK_BOX(toolbar), gtk_button_new_with_label("Reply"), FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(toolbar), gtk_button_new_with_label("Archive"), FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(outer), toolbar, FALSE, FALSE, 0);
  GtkWidget *list = gtk_box_new(GTK_ORIENTATION_VERTICAL, 2);
  gtk_box_pack_start(GTK_BOX(list), gtk_label_new("Lunch on Friday?"), FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(list), gtk_label_new("Your invoice is ready"), FALSE, FALSE, 0);
  gtk_box_pack_start(GTK_BOX(outer), list, TRUE, TRUE, 0);
  gtk_container_add(GTK_CONTAINER(window), outer);
  g_signal_connect(window, "destroy", G_CALLBACK(gtk_main_quit), NULL);
  signal(SIGUSR1, on_usr1);
  g_timeout_add(50, tick, NULL);
  gtk_widget_show_all(window);
  printf("READY\n");
  fflush(stdout);
  gtk_main();
  return 0;
}
