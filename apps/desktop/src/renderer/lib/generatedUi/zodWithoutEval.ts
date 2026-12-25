import { config } from "zod";

// zod compiles its checks with `new Function`, which the window's Content
// Security Policy blocks: even its caught attempt is reported as a
// violation. json-render builds checks as it loads, so this has to run
// before json-render does: `jsonRender.ts` imports this file first.
config({ jitless: true });

export { z } from "zod";
