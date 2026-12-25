import { describe, expect, it } from "vitest";
import { webhookUrlError } from "./webhook-url";

describe("webhookUrlError (#1634)", () => {
  it.each([
    "https://api.example.com/flowfi",
    "https://API.example.com",
    "https://hooks.example.com:8443/a/b?c=d#e",
  ])("accepts %s", (value) => {
    expect(webhookUrlError(value, { allowLoopback: false })).toBeNull();
  });

  it.each([
    ["", /enter the endpoint/i],
    ["   ", /enter the endpoint/i],
    [" https://api.example.com", /spaces/i],
    ["example.com", /full url/i],
    ["https//example.com", /full url/i],
    ["http://api.example.com", /must use https/i],
    ["HTTP://api.example.com", /must use https/i],
    ["ws" + "://api.example.com", /start with https/i],
    ["javascript:alert(1)", /start with https/i],
    ["https://user@api.example.com", /username or password/i],
  ])("rejects %j", (value, message) => {
    expect(webhookUrlError(value, { allowLoopback: false })).toMatch(message);
  });

  describe("loopback endpoints", () => {
    const loopback = ["http://localhost:3000/hook", "http://127.0.0.1/hook", "http://[::1]:8080", "https://localhost"];

    it.each(loopback)("accepts %s when loopback is allowed", (value) => {
      expect(webhookUrlError(value, { allowLoopback: true })).toBeNull();
    });

    it.each(loopback)("rejects %s when it is not", (value) => {
      expect(webhookUrlError(value, { allowLoopback: false })).toMatch(/local development/i);
    });

    it("does not treat look-alike hosts as loopback", () => {
      expect(webhookUrlError("http://localhost.example.com", { allowLoopback: true })).toMatch(/must use https/i);
      expect(webhookUrlError("http://127.0.0.1.nip.io", { allowLoopback: true })).toMatch(/must use https/i);
    });

    it("allows loopback by default outside production builds", () => {
      expect(process.env.NODE_ENV).not.toBe("production");
      expect(webhookUrlError("http://localhost:3000")).toBeNull();
    });
  });
});
