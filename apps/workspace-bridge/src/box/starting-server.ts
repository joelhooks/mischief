import { notServing, startingServer } from "../starting-server.js";

export const stoppingRefusal = notServing(
  "The box manager is stopping. Nothing was started or recorded for this request; repeat it with the same requestId after retry-after."
);

export const createStartingServer = startingServer(
  notServing(
    "The box manager is starting. Nothing was started or recorded for this request; repeat it with the same requestId after retry-after."
  ),
  stoppingRefusal
);
