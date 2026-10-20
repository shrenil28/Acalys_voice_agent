import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Body, Controller, HttpCode, Module, Post, Req } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyRequest } from "fastify";
import { carrierRawBody, configureCarrierWebhookBodyParser } from "../../src/modules/calls/inbound/carrier-webhook-body.js";

/** Echoes what the parser produced, and whether raw bytes were kept. */
@Controller()
class EchoController {
  @Post("carrier/test/events")
  @HttpCode(200)
  carrier(@Req() request: FastifyRequest, @Body() body: unknown) {
    return { body, raw: carrierRawBody(request)?.toString("utf8") ?? null };
  }

  @Post("dashboard/v1/echo")
  @HttpCode(200)
  other(@Req() request: FastifyRequest, @Body() body: unknown) {
    return { body, raw: carrierRawBody(request)?.toString("utf8") ?? null };
  }
}

@Module({ controllers: [EchoController] })
class EchoModule {}

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await NestFactory.create<NestFastifyApplication>(EchoModule, new FastifyAdapter({ bodyLimit: 1024 * 1024 }), { logger: false });
  configureCarrierWebhookBodyParser(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(async () => {
  await app?.close();
});

function post(url: string, payload: string, contentType = "application/json") {
  return app.getHttpAdapter().getInstance().inject({ method: "POST", url, payload, headers: { "content-type": contentType } });
}

describe("carrier webhook body parsing", () => {
  it("keeps the exact JSON bytes for a carrier route, whitespace and all", async () => {
    const payload = '{ "data" : {"id":"e1"} }\n';
    const response = await post("/carrier/test/events", payload);
    expect(response.json()).toEqual({ body: { data: { id: "e1" } }, raw: payload });
  });

  it("parses JSON exactly as before everywhere else, and keeps no bytes", async () => {
    const response = await post("/dashboard/v1/echo", '{"a":1}', "application/json; charset=utf-8");
    expect(response.json()).toEqual({ body: { a: 1 }, raw: null });
    // Fastify's default protections still apply.
    expect((await post("/dashboard/v1/echo", '{"__proto__":{"x":1}}')).statusCode).toBe(400);
    expect((await post("/dashboard/v1/echo", "")).statusCode).toBe(400);
    expect((await post("/dashboard/v1/echo", "{not json")).statusCode).toBe(400);
  });

  it("still keeps form bytes for a carrier route", async () => {
    const response = await post("/carrier/test/events", "CallSid=CA1&To=%2B1", "application/x-www-form-urlencoded");
    expect(response.json()).toEqual({ body: { CallSid: "CA1", To: "+1" }, raw: "CallSid=CA1&To=%2B1" });
  });
});
