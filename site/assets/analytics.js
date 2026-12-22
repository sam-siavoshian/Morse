// How the website is used, sent to PostHog: pages, clicks and recordings of
// visits, each marked surface: "website" so they stay apart from the app's.
//
// Where the law asks for a yes first (the EU, the UK and near them, told from
// the computer's time zone), nothing loads and nothing is kept until the
// visitor says yes. Elsewhere it is on, and "Cookies" at the foot of every
// page turns it off or on. The choice is kept on this computer.
(() => {
  const me = document.currentScript;
  const key = me && me.dataset.key, host = me && me.dataset.host;
  if (!key || !host || window.top !== window) return;

  const CHOICE = "morse-analytics";
  const read = () => { try { return localStorage.getItem(CHOICE); } catch { return null; } };
  const write = (v) => { try { localStorage.setItem(CHOICE, v); } catch {} };

  let zone = "";
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
  // An unknown time zone is asked too.
  const asks = !zone || zone === "UTC" || /^(Europe\/|Atlantic\/(Reykjavik|Canary|Madeira|Azores|Faroe|Faeroe)|Asia\/(Nicosia|Famagusta)|Africa\/Ceuta|Arctic\/|America\/(Cayenne|Guadeloupe|Martinique)|Indian\/(Reunion|Mayotte))/.test(zone);

  const agent = navigator.userAgent || "";
  const platform = /android|iphone|ipad|mobile/i.test(agent) ? "Phone or tablet" : /mac/i.test(agent) ? "Mac" : /win/i.test(agent) ? "Windows" : /linux|x11|cros/i.test(agent) ? "Linux" : "other";

  let on = false;
  const send = (event, props) => { if (on && window.posthog) window.posthog.capture(event, props); };

  function start() {
    if (on) return;
    on = true;
    if (window.posthog && window.posthog.__loaded) { window.posthog.opt_in_capturing({ captureEventName: false }); window.posthog.startSessionRecording(); return; }
    // PostHog's own loader: calls made before its script arrives wait in a queue.
    const q = (window.posthog = window.posthog || []);
    if (!q.__SV) {
      q._i = [];
      q.init = (k, config, name) => {
        const s = document.createElement("script");
        s.async = true;
        s.crossOrigin = "anonymous";
        s.src = config.api_host.replace(".i.posthog.com", "-assets.i.posthog.com") + "/static/array.js";
        document.head.append(s);
        q.people = q.people || [];
        for (const m of ["capture", "register", "opt_in_capturing", "opt_out_capturing", "startSessionRecording", "stopSessionRecording"]) q[m] = (...args) => { q.push([m, ...args]); };
        q._i.push([k, config, name || "posthog"]);
      };
      q.__SV = 1;
    }
    q.init(key, {
      api_host: host,
      person_profiles: "identified_only",
      capture_pageview: true,
      capture_pageleave: true,
      autocapture: true,
      enable_heatmaps: true,
      disable_surveys: true,
      capture_performance: { web_vitals: true },
      disable_session_recording: false,
      session_recording: { maskAllInputs: true },
      // On every event, the first page view included.
      before_send: (e) => { if (e) e.properties = { ...e.properties, surface: "website", platform }; return e; },
    });
  }

  function stop() {
    if (!on) return;
    on = false;
    if (window.posthog) { window.posthog.stopSessionRecording(); window.posthog.opt_out_capturing(); }
  }

  let box = null;
  function ask(focus) {
    if (box) return;
    box = document.createElement("section");
    box.className = "cookies";
    box.setAttribute("aria-label", "Cookies");
    const words = document.createElement("p");
    words.append("Can Morse use cookies to see how this website is used, with recordings of visits? ");
    const more = document.createElement("a");
    more.href = "/privacy";
    more.textContent = "Privacy";
    words.append(more);
    const row = document.createElement("div");
    row.className = "cookies-row";
    const button = (text, choice) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-ghost";
      b.textContent = text;
      b.addEventListener("click", () => { write(choice); box.remove(); box = null; if (choice === "yes") start(); else stop(); });
      row.append(b);
      return b;
    };
    const no = button("No", "no");
    button("Yes", "yes");
    box.append(words, row);
    document.body.append(box);
    if (focus) no.focus();
  }

  const said = read();
  if (said === "yes" || (said !== "no" && !asks)) start();
  else if (said !== "no") ask(false);
  for (const b of document.querySelectorAll("[data-analytics-choices]")) { b.hidden = false; b.addEventListener("click", () => ask(true)); }

  // What people do on the way to Morse. Clicks are counted by PostHog too;
  // these have names, so a funnel doesn't break when a button's words change.
  document.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const install = t.closest("[data-install]");
    if (install && t.closest("[data-install-copy]")) {
      const pressed = install.querySelector('[data-os][aria-pressed="true"]');
      send("install_command_copied", { command_for: pressed ? pressed.dataset.os : "unix", page: location.pathname });
    } else if (install && t.closest("[data-install-agent]")) send("agent_prompt_copied", { page: location.pathname });
    else if (t.closest(".nav-download")) send("download_clicked", { page: location.pathname });
  });
  if (location.pathname === "/paid") send("paid_page_seen", {});
})();
