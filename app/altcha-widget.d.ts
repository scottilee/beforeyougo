// The ALTCHA client widget (from the `altcha` package) registers an <altcha-widget>
// custom element. The package's own JSX typings don't reliably attach to React 19's
// JSX namespace, so declare the element here as a JSX intrinsic element.
import type React from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "altcha-widget": React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        /** Challenge data, or (v3) the URL to fetch a fresh challenge from. */
        challenge?: string;
        /** Name of the hidden input the solved payload is written to. */
        name?: string;
        /** When to auto-solve: "onload" solves in the background immediately. */
        auto?: string;
      };
    }
  }
}
