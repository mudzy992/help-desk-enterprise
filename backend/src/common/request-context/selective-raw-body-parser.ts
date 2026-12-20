import express, { type Request, type RequestHandler } from "express";

export const signedJsonWebhookPath = "/integrations/teams/messages";
const jsonBodyLimit = "512kb";

/**
 * Retain body-parser's input buffer only for the Teams signed webhook. Other JSON
 * requests are parsed normally but do not keep the raw byte buffer alive on req.
 */
export function createSelectiveRawBodyJsonParser(): RequestHandler {
  return express.json({
    limit: jsonBodyLimit,
    verify: (request: Request, _response, buffer) => {
      if (
        request.method.toUpperCase() === "POST" &&
        request.path === signedJsonWebhookPath
      ) {
        (request as Request & { rawBody?: Buffer }).rawBody = buffer;
      }
    },
  });
}

/** Preserve Nest/Express' existing urlencoded parser behavior when auto parsers are disabled. */
export function createUrlencodedBodyParser(): RequestHandler {
  return express.urlencoded({ extended: true });
}
