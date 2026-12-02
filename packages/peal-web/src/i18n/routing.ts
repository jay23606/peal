import { defineRouting } from "next-intl/routing";

// English is the default and needs no prefix (/), French lives under /fr.
// Each locale serves the staff console under /<locale>/admin, which Access
// guards: the Environment stack's routes name each locale's
// (packages/peal-stacks/environment/src/Routes.ts).
export const routing = defineRouting({
  defaultLocale: "en",
  localePrefix: "as-needed",
  locales: ["en", "fr"],
});
