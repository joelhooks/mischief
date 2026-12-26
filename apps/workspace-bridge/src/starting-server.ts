import { createServer } from "@mischief/model-bridge/server";

type RequestHandler = NonNullable<Parameters<typeof createServer>[1]>;

export const notServing = (message: string) => ({
  body: { error: { message, type: "workspace_bridge_error" } },
  headers: {
    "cache-control": "no-store",
    "content-type": "application/json",
    "retry-after": "3",
  },
  status: 503,
});

const refuseAll = (refusal: ReturnType<typeof notServing>): RequestHandler => {
  const body = JSON.stringify(refusal.body);

  return (_request, response) => {
    response.writeHead(refusal.status, refusal.headers).end(body);
  };
};

export const startingServer = (
  starting: ReturnType<typeof notServing>,
  stopping: ReturnType<typeof notServing>
) => {
  const refuseUntilReady = refuseAll(starting);
  const refuseWhileStopping = refuseAll(stopping);

  return () => {
    const server = createServer().on("request", refuseUntilReady);

    const stepAside = (event: string | symbol) => {
      if (event === "request") {
        server.off("request", refuseUntilReady);
        server.off("newListener", stepAside);
      }
    };

    return server.on("newListener", stepAside).on("removeListener", (event) => {
      if (event === "request" && !server.listening) {
        server.on("request", refuseWhileStopping);
      }
    });
  };
};
