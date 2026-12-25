import { main } from "./remote.ts";

process.exitCode = await main(process.argv.slice(2), process.env);
