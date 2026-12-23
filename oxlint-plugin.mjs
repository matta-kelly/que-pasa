// The rule that Oxlint does not have, in ESLint's plugin format. oxlint.config.ts turns it on.
export default {
  meta: { name: "que-pasa" },
  rules: {
    "no-in-operator": {
      meta: { type: "suggestion", schema: [] },
      create: (context) => ({
        "BinaryExpression[operator='in']"(node) {
          context.report({
            node,
            message:
              "Use Object.hasOwn: `in` also finds the object prototype's names.",
          });
        },
      }),
    },
  },
};
