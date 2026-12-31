// The rules that Oxlint does not have, in ESLint's plugin format. oxlint.config.ts turns them on.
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
    "no-variable-replacement": {
      meta: { type: "problem", schema: [] },
      create: (context) => ({
        "CallExpression[callee.property.name=/^replace(All)?$/][arguments.length=2]"(
          node,
        ) {
          const next = node.arguments[1];
          const written =
            next.type === "Literal" ||
            (next.type === "TemplateLiteral" && next.expressions.length === 0);
          const computed =
            next.type === "ArrowFunctionExpression" ||
            next.type === "FunctionExpression";
          if (written || computed) return;
          context.report({
            node: next,
            message:
              "Give the new text as a function, `() => text`: in a string, `$&`, `$'` and `$$` are patterns, not text.",
          });
        },
      }),
    },
  },
};
