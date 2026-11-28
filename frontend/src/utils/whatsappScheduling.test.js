import test from "node:test";
import assert from "node:assert/strict";

import { buildSchedulingMessage, buildSchedulingWhatsAppUrl } from "./whatsappScheduling.js";

test("scheduling message includes each package, student identity, subject and remaining quantity", () => {
  const message = buildSchedulingMessage([
    {
      id: "package-1",
      payment_id: "payment-1",
      package_name: "Foundation",
      student_name: "Student One",
      student_email: "one@example.com",
      selected_subject_name: "Mathematics",
      total_classes: 25,
      classes_scheduled_total: 10,
    },
    {
      id: "package-2",
      payment_id: "payment-2",
      package_name: "Momentum",
      student_name: "Student Two",
      student_email: "two@example.com",
      selected_subject_name: "Physics",
      total_classes: 50,
      classes_scheduled_total: 20,
    },
  ]);

  assert.match(message, /Foundation/);
  assert.match(message, /Momentum/);
  assert.match(message, /one@example\.com/);
  assert.match(message, /two@example\.com/);
  assert.match(message, /Mathematics/);
  assert.match(message, /Physics/);
  assert.match(message, /Classes to schedule: 15/);
  assert.match(message, /Classes to schedule: 30/);
  assert.match(message, /payment-1/);
  assert.match(message, /payment-2/);
});

test("WhatsApp link uses the official number and URL-encodes the message", () => {
  const url = new URL(buildSchedulingWhatsAppUrl([{
    id: "package-1",
    package_name: "Foundation",
    student_name: "Student",
    student_email: "student@example.com",
    selected_subject_name: "Mathematics",
    total_classes: 25,
    classes_scheduled_total: 0,
  }]));

  assert.equal(url.origin, "https://wa.me");
  assert.equal(url.pathname, "/918929839177");
  assert.match(url.searchParams.get("text"), /student@example\.com/);
  assert.match(url.searchParams.get("text"), /Mathematics/);
});
