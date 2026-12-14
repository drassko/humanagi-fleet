// Applies the stored theme before the first paint (F-02). Runs before any module,
// so it repeats the key and the two values; settings.test.ts checks the key.
(function () {
  try {
    var stored = JSON.parse(localStorage.getItem("humanagi.settings.v1") || "{}");
    if (stored.theme === "light" || stored.theme === "dark") {
      document.documentElement.dataset.theme = stored.theme;
    }
  } catch {
    // Unreadable storage keeps the default (dark).
  }
})();
