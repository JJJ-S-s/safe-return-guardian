/* 归途守护 Edge Function 入口：逻辑名 app，运行时 edge。 */

import { handler } from "./handler.ts";

Deno.serve(handler);
