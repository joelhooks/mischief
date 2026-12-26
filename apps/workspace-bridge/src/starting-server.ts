import { createServer } from "@mischief/model-bridge/server";

export const startingServer = (message: string) => {
  const starting = JSON.stringify({
    error: { message, type: "workspace_bridge_error" },
  });

  const refuseUntilReady: Parameters<typeof createServer>[1] = (
    _request,
    response
  ) => {
    response
      .writeHead(503, {
        "cache-control": "no-store",
        "content-type": "application/json",
        "retry-after": "3",
      })
      .end(starting);
  };

  return () => {
    const server = createServer().on("request", refuseUntilReady);

    const stepAside = (event: string | symbol) => {
      if (event === "request") {
        server.off("request", refuseUntilReady);
        server.off("newListener", stepAside);
      }
    };

    return server.on("newListener", stepAside);
  };
};
