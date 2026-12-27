import { Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

export const withoutRedirects = (client: HttpClient.HttpClient) =>
  HttpClient.transformResponse(
    client,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })
  );

export const isRedirect = (status: number) => status >= 300 && status < 400;
