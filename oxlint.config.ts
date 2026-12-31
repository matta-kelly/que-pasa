import { defineConfig } from "oxlint";

// Rules that Oxlint has and its correctness category does not hold.
const addedRules = [
  "eslint/no-array-constructor",
  "eslint/no-case-declarations",
  "eslint/no-empty",
  "eslint/no-fallthrough",
  "eslint/no-prototype-builtins",
  "eslint/no-regex-spaces",
  "eslint/no-unexpected-multiline",
  "eslint/no-useless-assignment",
  "eslint/no-var",
  "eslint/prefer-const",
  "eslint/prefer-rest-params",
  "eslint/prefer-spread",
  "eslint/preserve-caught-error",
  "typescript/ban-ts-comment",
  "typescript/no-empty-object-type",
  "typescript/no-explicit-any",
  "typescript/no-namespace",
  "typescript/no-require-imports",
  "typescript/no-unnecessary-type-constraint",
  "typescript/no-unsafe-function-type",
  // `in` also finds the names of the object prototype, so a field named `constructor` is found where there is none.
  "que-pasa/no-in-operator",
  // `$` in the new text is a pattern, so text from a variable is changed on its way in.
  "que-pasa/no-variable-replacement",
];

export default defineConfig({
  plugins: ["eslint", "typescript", "unicorn", "oxc"],
  // Our own rules, in ESLint's plugin format.
  jsPlugins: ["./oxlint-plugin.mjs"],
  // The default rules of each plugin. They warn if left alone, and a warning does not fail the lint.
  categories: { correctness: "error" },
  options: { denyWarnings: true, reportUnusedDisableDirectives: "error" },
  rules: {
    ...Object.fromEntries(addedRules.map((rule) => [rule, "error"])),
    // Oxlint skips a name that starts with "_". No name is empty, so these patterns skip none.
    "eslint/no-unused-vars": [
      "error",
      { varsIgnorePattern: "^$", argsIgnorePattern: "^$" },
    ],
  },
  overrides: [
    {
      // Off here: it finds one spread that does no harm. The package ships this file with its comments, so a fix, or a
      // comment that turns the rule off, changes what is published.
      files: ["server/chat/stream.ts"],
      rules: { "unicorn/no-useless-spread": "off" },
    },
  ],
});
