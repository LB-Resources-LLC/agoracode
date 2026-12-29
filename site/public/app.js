(() => {
  "use strict";

  const THEME_KEY = "agoracode-site-theme";
  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");

  function setTheme(theme, save) {
    root.dataset.theme = theme;
    if (themeBtn) {
      themeBtn.setAttribute("aria-label", theme === "dark" ? "Switch to light mode" : "Switch to dark mode");
      themeBtn.textContent = theme === "dark" ? "☀" : "☾";
    }
    if (save) {
      try { localStorage.setItem(THEME_KEY, theme); } catch {}
    }
  }

  let initial = "light";
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") initial = saved;
    else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) initial = "dark";
  } catch {}
  setTheme(initial, false);

  themeBtn?.addEventListener("click", () => {
    setTheme(root.dataset.theme === "dark" ? "light" : "dark", true);
  });

  // Generic tab groups (screenshot gallery + MCP setup)
  document.querySelectorAll("[data-tabs]").forEach((group) => {
    const buttons = Array.from(group.querySelectorAll('[role="tab"]'));
    const panels = Array.from(group.querySelectorAll('[role="tabpanel"]'));
    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("aria-controls");
        buttons.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
        panels.forEach((p) => { p.hidden = p.id !== target; });
      });
    });
  });

  // Copy buttons
  document.querySelectorAll("[data-copy-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      const text = target.textContent.trim();
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = orig; }, 1600);
      } catch {
        btn.textContent = "Select & Copy";
      }
    });
  });
  // Demo video voiceover toggle (unmute + restart from 0:00 on click)
  const demoVideo = document.getElementById("demo-video");
  const soundBtn = document.getElementById("btn-demo-sound");
  if (demoVideo && soundBtn) {
    const syncSoundLabel = () => {
      soundBtn.textContent = demoVideo.muted ? "Play with Voiceover" : "Mute Voiceover";
    };
    soundBtn.addEventListener("click", async () => {
      if (demoVideo.muted) {
        demoVideo.muted = false;
        demoVideo.currentTime = 0;
        await demoVideo.play().catch(() => {});
      } else {
        demoVideo.muted = true;
      }
      syncSoundLabel();
    });
    demoVideo.addEventListener("volumechange", syncSoundLabel);
    syncSoundLabel();
  }
})();
