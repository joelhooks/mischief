import { notServing, refuseAll, startingServer } from "../starting-server.js";

export const stoppingRefusal = notServing(
  "The box manager is stopping. Nothing was started or recorded for this request; repeat it with the same requestId after retry-after."
);

const refuseWhileStopping = refuseAll(stoppingRefusal);

const createRefusingServer = startingServer(
  "The box manager is starting. Nothing was started or recorded for this request; repeat it with the same requestId after retry-after."
);

export const createStartingServer = () => {
  const server = createRefusingServer();

  return server.on("removeListener", (event) => {
    if (event === "request" && !server.listening) {
      server.on("request", refuseWhileStopping);
    }
  });
};
