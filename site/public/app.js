(() => {
  "use strict";

  const THEME_KEY = "agoracode-site-theme";
  const root = document.documentElement;
  const themeBtn = document.getElementById("theme-toggle");
  const srStatus = document.getElementById("sr-status");

  function announce(msg) {
    if (!srStatus) return;
    srStatus.textContent = "";
    requestAnimationFrame(() => { srStatus.textContent = msg; });
  }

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

  let initial = root.dataset.theme === "light" ? "light" : "dark";
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") initial = saved;
    else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) initial = "light";
  } catch {}
  setTheme(initial, false);

  themeBtn?.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    setTheme(next, true);
    announce(`Switched to ${next} mode`);
  });

  // Mobile navigation menu
  const menuBtn = document.getElementById("mobile-menu-toggle");
  const mobileNav = document.getElementById("mobile-nav-drawer");
  if (menuBtn && mobileNav) {
    const closeMenu = () => {
      mobileNav.hidden = true;
      menuBtn.setAttribute("aria-expanded", "false");
    };
    menuBtn.addEventListener("click", () => {
      const open = mobileNav.hidden;
      mobileNav.hidden = !open;
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    mobileNav.querySelectorAll("a").forEach((a) => a.addEventListener("click", closeMenu));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !mobileNav.hidden) {
        closeMenu();
        menuBtn.focus();
      }
    });
  }

  // Accessible tab groups with keyboard navigation (ArrowLeft/Right, Home, End)
  document.querySelectorAll("[data-tabs]").forEach((group) => {
    const buttons = Array.from(group.querySelectorAll('[role="tab"]'));
    const panels = Array.from(group.querySelectorAll('[role="tabpanel"]'));

    function activate(btn, moveFocus) {
      const target = btn.getAttribute("aria-controls");
      buttons.forEach((b) => {
        const selected = b === btn;
        b.setAttribute("aria-selected", String(selected));
        b.tabIndex = selected ? 0 : -1;
      });
      panels.forEach((p) => { p.hidden = p.id !== target; });
      if (moveFocus) btn.focus();
    }

    buttons.forEach((btn, idx) => {
      btn.addEventListener("click", () => activate(btn, false));
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          activate(buttons[(idx + 1) % buttons.length], true);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          activate(buttons[(idx - 1 + buttons.length) % buttons.length], true);
        } else if (e.key === "Home") {
          e.preventDefault();
          activate(buttons[0], true);
        } else if (e.key === "End") {
          e.preventDefault();
          activate(buttons[buttons.length - 1], true);
        }
      });
    });
  });

  // Copy buttons with accessible status feedback
  document.querySelectorAll("[data-copy-target]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (!target) return;
      const text = target.textContent.trim();
      const orig = btn.textContent;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Copied";
        announce("Command copied to clipboard");
        setTimeout(() => { btn.textContent = orig; }, 1600);
      } catch {
        btn.textContent = "Copy failed";
        announce("Could not copy automatically. Select the command text to copy.");
        setTimeout(() => { btn.textContent = orig; }, 2000);
      }
    });
  });

  // Demo video voiceover toggle (preserves playback position; only restarts if ended)
  const demoVideo = document.getElementById("demo-video");
  const soundBtn = document.getElementById("btn-demo-sound");
  if (demoVideo && soundBtn) {
    const syncSoundLabel = () => {
      const playingWithAudio = !demoVideo.paused && !demoVideo.muted;
      soundBtn.textContent = playingWithAudio ? "Mute Voiceover" : "Play with Voiceover";
    };
    soundBtn.addEventListener("click", async () => {
      if (demoVideo.paused || demoVideo.muted) {
        demoVideo.muted = false;
        if (demoVideo.ended) demoVideo.currentTime = 0;
        await demoVideo.play().catch(() => {});
      } else {
        demoVideo.muted = true;
      }
      syncSoundLabel();
    });
    demoVideo.addEventListener("volumechange", syncSoundLabel);
    demoVideo.addEventListener("play", syncSoundLabel);
    demoVideo.addEventListener("pause", syncSoundLabel);
    syncSoundLabel();
  }
})();
