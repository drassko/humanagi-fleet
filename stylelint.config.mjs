// CSS lint (F-01, rules 21 and 22, ADR-0038). Raw colours and reserved
// status/severity tokens are allowed only where the design system defines them.
/** @type {import("stylelint").Config} */
export default {
  ignoreFiles: [
    "docs/**",
    "workers/**",
    "edge/**",
    "**/.venv/**",
    "**/node_modules/**",
    "**/dist/**",
    "**/coverage/**",
    "**/storybook-static/**",
    // Generated copy of docs/design-system/tokens.css (checked by pnpm check:docs).
    "packages/design-system/src/styles/tokens.css",
    // Scratch file the shadcn CLI writes to; ignored by Git, imported by nothing.
    "packages/design-system/src/styles/shadcn-scratch.css",
  ],
  rules: {
    "color-no-hex": true,
    "color-named": "never",
    "function-disallowed-list": ["rgb", "rgba", "hsl", "hsla", "oklch", "color-mix"],
    "declaration-property-value-disallowed-list": {
      "/.*/": ["/var\\(--(status|sev)-/"],
    },
  },
  overrides: [
    {
      // Keycloak's field errors use status-error, as the design system's Field
      // does (F-04 §11); every other reserved name stays refused here.
      files: ["deploy/compose/keycloak/themes/humanagi/login/resources/css/login.css"],
      rules: {
        "declaration-property-value-disallowed-list": {
          "/.*/": ["/var\\(--(sev-|status-(?!error\\)))/"],
        },
      },
    },
    {
      // The theme registers the reserved names and the status tints (color-mix, §20.4).
      files: ["packages/design-system/src/styles/theme.css"],
      rules: {
        "function-disallowed-list": ["rgb", "rgba", "hsl", "hsla", "oklch"],
        "declaration-property-value-disallowed-list": null,
      },
    },
  ],
};
