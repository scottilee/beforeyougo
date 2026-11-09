import js from "@eslint/js";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

// Pragmatic shared config: typescript-eslint `recommended` + react-hooks +
// jsx-a11y. Stylistic concerns are left to Prettier (eslint-config-prettier
// disables any rules that would conflict). Real-bug rules stay as errors;
// noisy/stylistic ones are downgraded to warnings.
export default tseslint.config(
  {
    ignores: ["build/", ".react-router/", "node_modules/", "coverage/", "public/"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  jsxA11y.flatConfigs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // autoFocus is a deliberate UX choice on search inputs here; keep it
      // visible as a warning rather than a hard error.
      "jsx-a11y/no-autofocus": "warn",
      // Custom input components (e.g. chip inputs) render their own control,
      // which this rule can't see statically — keep it as a warning.
      "jsx-a11y/label-has-associated-control": "warn",
      // shadcn/ui heading components (e.g. AlertTitle) receive their content via
      // children at the call site, which this rule can't see statically.
      "jsx-a11y/heading-has-content": "warn",
      // Modal/lightbox backdrops use click-to-close as a mouse enhancement
      // alongside a real close button + Escape handler — keep these as warnings
      // rather than blocking on full non-interactive-element keyboard semantics.
      "jsx-a11y/click-events-have-key-events": "warn",
      "jsx-a11y/no-static-element-interactions": "warn",
      "jsx-a11y/no-noninteractive-element-interactions": "warn",
    },
  },
  // Plain JS / ESM tooling (sqitch wrapper, config files) runs in Node.
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  // Dev-only seed/admin scripts may use `any` against loosely-typed external
  // data (e.g. Wikidata responses).
  {
    files: ["scripts/**"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  prettier,
);
