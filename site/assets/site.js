// The top bar (site/layout.js): it darkens once the page scrolls under it,
// and the Download button shows the logo of this computer: Apple's, Windows'
// or Tux. On a phone or tablet that isn't an iPhone or iPad it shows none.
(() => {
  const nav = document.querySelector(".nav");
  if (!nav) return;
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || "";
  const agent = navigator.userAgent || "";
  const os = /android/i.test(agent) ? "" : /mac|iphone|ipad/i.test(platform) ? "mac" : /win/i.test(platform) ? "windows" : /linux|x11|cros/i.test(platform) ? "linux" : "";
  for (const g of nav.querySelectorAll("[data-os-glyph]")) g.toggleAttribute("hidden", g.dataset.osGlyph !== os);
  // Over the sky the bar is clear glass; on a plain page it starts dark.
  const plain = !document.querySelector(".hero");
  const onScroll = () => nav.classList.toggle("scrolled", plain || window.scrollY > 8);
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
})();

// The install box (site/pages.js installBox): shows the command for this
// computer, copies it, and copies a request for a coding assistant ("Or with
// your agent"). Without this script the page still shows both commands as
// text, and the buttons stay hidden.
(() => {
  const boxes = [...document.querySelectorAll("[data-install]")];
  if (!boxes.length) return;

  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || "";
  let os = /win/i.test(platform) ? "windows" : "unix";

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Older browsers, or the clipboard refused: copy from a hidden text box.
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch {}
      area.remove();
      return ok;
    }
  }

  // Show `text` on a button for a moment, then put its own words back.
  function flash(label, text, ms) {
    if (!label.dataset.rest) label.dataset.rest = label.textContent;
    label.textContent = text;
    clearTimeout(label._t);
    label._t = setTimeout(() => { label.textContent = label.dataset.rest; }, ms);
  }

  function show(next) {
    os = next;
    for (const box of boxes) {
      box.querySelector("[data-install-cmd]").textContent = box.dataset[os];
      box.querySelector("[data-install-sign]").textContent = os === "windows" ? ">" : "$";
      box.querySelector("[data-install-where]").textContent = os === "windows" ? "Paste it in PowerShell." : "Paste it in Terminal.";
      for (const b of box.querySelectorAll("[data-os]")) b.setAttribute("aria-pressed", String(b.dataset.os === os));
    }
  }

  for (const box of boxes) {
    const status = box.querySelector("[data-install-status]");
    const say = (text) => { status.textContent = ""; setTimeout(() => { status.textContent = text; }, 50); };

    for (const el of box.querySelectorAll("[data-js]")) el.hidden = false;
    for (const el of box.querySelectorAll("[data-no-js]")) el.hidden = true;
    for (const b of box.querySelectorAll("[data-os]")) b.addEventListener("click", () => show(b.dataset.os));

    const copyButton = box.querySelector("[data-install-copy]");
    copyButton.addEventListener("click", async () => {
      const ok = await copy(box.dataset[os]);
      flash(copyButton, ok ? "Copied" : "Select it to copy", 1600);
      say(ok ? "Copied the install command." : "Couldn't copy. Select the command and copy it.");
    });

    const agent = box.querySelector("[data-install-agent]");
    const agentLabel = agent.querySelector("[data-install-agent-label]");
    agent.addEventListener("click", async () => {
      const ok = await copy(box.dataset.prompt);
      flash(agentLabel, ok ? "Copied. Paste it to your agent" : "Couldn't copy", 2400);
      say(ok ? "Copied a request to install Morse. Paste it into Claude Code, Codex or Cursor." : "Couldn't copy the request.");
    });
  }
  show(os);
})();

// Pricing: show each plan in dollars or in credits. The numbers count to the
// new value (straight there with reduced motion). Only writes text.
(() => {
  const group = document.querySelector("[data-price-switch]");
  if (!group) return;
  group.hidden = false;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const cards = [...document.querySelectorAll(".plan")].map((card) => ({
    amount: card.querySelector("[data-price]"),
    unit: card.querySelector("[data-unit-price]"),
  }));
  const label = (show, n) => (show === "price" ? `$${n.toLocaleString("en-US")}` : n.toLocaleString("en-US"));
  let frame = 0;
  const show = (what) => {
    for (const b of group.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.show === what));
    cancelAnimationFrame(frame);
    const from = cards.map((c) => Number(c.amount.dataset.now ?? c.amount.dataset.price));
    const to = cards.map((c) => Number(what === "price" ? c.amount.dataset.price : c.amount.dataset.credits));
    cards.forEach((c, i) => {
      c.unit.textContent = what === "price" ? c.unit.dataset.unitPrice : c.unit.dataset.unitCredits;
      c.amount.dataset.now = String(to[i]);
    });
    const start = performance.now();
    const step = (now) => {
      const t = reduced ? 1 : Math.min(1, (now - start) / 600);
      const e = 1 - (1 - t) ** 3;
      cards.forEach((c, i) => { c.amount.textContent = label(what, Math.round(from[i] + (to[i] - from[i]) * e)); });
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
  group.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-show]");
    if (b) show(b.dataset.show);
  });
})();
