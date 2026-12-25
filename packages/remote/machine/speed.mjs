// Keeps every CPU of this machine busy for three seconds and prints the
// percentage of that time the host gave to someone else.
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker } from "node:worker_threads";

const cpuTimes = () => {
  const line = readFileSync("/proc/stat", "utf8").split("\n", 1)[0] ?? "";
  const [user = 0, nice = 0, system = 0, , , irq = 0, softirq = 0, steal = 0] = line
    .split(/\s+/)
    .slice(1)
    .map(Number);
  return { used: user + nice + system + irq + softirq, stolen: steal };
};

if (isMainThread) {
  const before = cpuTimes();
  let left = availableParallelism();
  for (let count = left; count > 0; count -= 1) {
    new Worker(fileURLToPath(import.meta.url)).on("exit", () => {
      left -= 1;
      if (left === 0) {
        const after = cpuTimes();
        const used = after.used - before.used;
        const stolen = after.stolen - before.stolen;
        console.log(Math.round((100 * stolen) / (used + stolen + 1)));
      }
    });
  }
} else {
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    // Busy on purpose.
  }
}
