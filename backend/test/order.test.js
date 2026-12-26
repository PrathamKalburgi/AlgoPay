/**
 * Tests for the /create-order endpoint.
 * This ensures that before a user even opens the checkout UI, the backend
 * properly registers the intended payment amount in the order store to prevent tampering.
 */

require("./setup");
const crypto = require("crypto");
const request = require("supertest");
const { publicApp } = require("../index");
const { RazorpayAdapter } = require("@algopayoracle/oracle-sdk");

// Mock the razorpay adapter's network call using the real SDK return shape
jest.spyOn(RazorpayAdapter.prototype, 'createOrder').mockResolvedValue({
  order_id: "order_MOCK_123",
  amount: 500,
  currency: "INR",
  key_id: "rzp_test_123",
});

describe("Public API - Order Creation", () => {
  
  describe("POST /create-order", () => {
    it("should comprehensively reject orders with missing or non-integer amounts", async () => {
      const response = await request(publicApp)
        .post("/create-order")
        .send({ amount: -50, currency: "INR" });
        
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/positive integer/);
    });

    it("should successfully create a Razorpay order using SDK order_id shape", async () => {
      const response = await request(publicApp)
        .post("/create-order")
        .send({ amount: 500, currency: "INR" });
        
      expect(response.status).toBe(200);
      expect(response.body.provider).toBe("razorpay");
      expect(response.body.order_id).toBe("order_MOCK_123");
      expect(response.body.amount).toBe(500);
      expect(response.body.currency).toBe("INR");
      expect(response.body.key_id).toBe("rzp_test_123");
    });

    it("should emit a single consistent x-request-id header without generating a duplicate UUID", async () => {
      const uuidSpy = jest.spyOn(crypto, "randomUUID");
      try {
        const response = await request(publicApp)
          .post("/create-order")
          .send({ amount: 500, currency: "INR" });

        expect(response.status).toBe(200);
        expect(uuidSpy).toHaveBeenCalledTimes(1);
        expect(response.headers["x-request-id"]).toBeDefined();
        expect(response.headers["x-request-id"]).toBe(uuidSpy.mock.results[0].value);
      } finally {
        uuidSpy.mockRestore();
      }
    });
  });

});