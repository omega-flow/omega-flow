const baseConfig = require("../../jest.config.base");

// @xyflow/react 13 and its dependencies (@xyflow/system, d3-*, zustand, …)
// ship ES modules only, so ts-jest has to transpile them to CommonJS too.
const esmPackages = [
  "@xyflow",
  "d3-",
  "internmap",
  "classcat",
  "zustand",
  "react-compiler-runtime",
].join("|");

module.exports = {
  ...baseConfig,
  displayName: "@omega-flow/editor",
  transform: {
    "^.+\\.tsx?$": "ts-jest",
    "^.+\\.m?js$": ["ts-jest", { tsconfig: { allowJs: true }, isolatedModules: true }],
  },
  transformIgnorePatterns: [`node_modules/(?!(\\.pnpm/)?(${esmPackages}))`],
};
