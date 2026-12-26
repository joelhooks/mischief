import { startingServer } from "../starting-server.js";

export const createStartingServer = startingServer(
  "The box manager is starting. Nothing was started or recorded for this request; repeat it with the same requestId after retry-after."
);
