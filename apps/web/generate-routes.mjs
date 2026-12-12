import { Generator, getConfig } from "@tanstack/router-generator";

await new Generator({ config: getConfig(), root: import.meta.dirname }).run();
