import { beforeEach, describe, expect, it } from "vitest";
import {
  applyThemePreference,
  readThemePreference,
  resolveTheme,
  saveThemePreference,
  THEME_STORAGE_KEY,
} from "@/features/shell/theme";

beforeEach(() => {
  document.documentElement.className = "dark";
  document.documentElement.style.colorScheme = "";
  window.localStorage.clear();
});

describe("dashboard theme", () => {
  it("applies light mode to the document and color scheme", () => {
    expect(applyThemePreference("light", document.documentElement, true)).toBe("light");
    expect(document.documentElement.classList.contains("light")).toBe(true);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("resolves system mode in both directions", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });

  it("persists and restores a valid preference", () => {
    saveThemePreference("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(readThemePreference()).toBe("light");
  });

  it("falls back safely when stored data is invalid", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "sepia");
    expect(readThemePreference()).toBe("dark");
  });
});
