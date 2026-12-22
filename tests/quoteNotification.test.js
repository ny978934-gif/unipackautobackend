import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import test from "node:test";
import {
  buildSparePartsQuotationEmail,
  buildQuoteRequestOwnerEmail,
  buildQuoteRequestConfirmationEmail,
  calculateQuotationTotals,
  createQuotationNumber,
  deliverEmailToRecipients,
  describeEmailFailure,
  formatINR,
  getEmailConfiguration,
  sendFinalQuotation,
  sendQuoteRequestNotification,
} from "../services/quoteNotification.js";
import { buildQuotationPdf } from "../services/quotePdf.js";

test("configures Gmail notifications and removes spaces from grouped app passwords", () => {
  const config = getEmailConfiguration({
    GMAIL_USER: "quotes@unipackauto.in",
    GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop",
    ADMIN_EMAIL: "quotes@unipackauto.in",
    SMTP_HOST: "smtp.old-provider.example",
    SMTP_USER: "old-sender@example.com",
    SMTP_PASS: "old-password",
  });

  assert.deepEqual(config.transport, {
    service: "gmail",
    auth: { user: "quotes@unipackauto.in", pass: "abcdefghijklmnop" },
  });
  assert.equal(config.from, "quotes@unipackauto.in");
  assert.equal(config.to, "old-sender@example.com");
});

test("rejects partially configured Gmail credentials", () => {
  assert.throws(
    () => getEmailConfiguration({ GMAIL_USER: "quotes@unipackauto.in", ADMIN_EMAIL: "sales@unipackauto.in" }),
    /GMAIL_USER and GMAIL_APP_PASSWORD/
  );
});

test("sends Gmail notifications to SMTP_USER instead of ADMIN_EMAIL when configured", () => {
  const config = getEmailConfiguration({
    GMAIL_USER: "quotes@unipackauto.in",
    GMAIL_APP_PASSWORD: "abcdefghijklmnop",
    ADMIN_EMAIL: "sales@unipackauto.in",
    SMTP_USER: "owner@unipackauto.in",
  });
  assert.equal(config.to, "owner@unipackauto.in");
});

test("falls back to ADMIN_EMAIL when SMTP_USER is not configured", () => {
  const config = getEmailConfiguration({
    GMAIL_USER: "quotes@unipackauto.in",
    GMAIL_APP_PASSWORD: "abcdefghijklmnop",
    ADMIN_EMAIL: "sales@unipackauto.in",
  });
  assert.equal(config.to, "sales@unipackauto.in");
});

test("gives actionable guidance for common Gmail authentication and VPS network failures", () => {
  assert.match(
    describeEmailFailure(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 })),
    /App Password/
  );
  assert.match(
    describeEmailFailure(Object.assign(new Error("Connection timed out"), { code: "ETIMEDOUT" })),
    /outbound SMTP/
  );
});

test("sends identical quotation content separately to the owner and customer", async () => {
  const sentMessages = [];
  const transporter = {
    async sendMail(message) {
      sentMessages.push(message);
      return { accepted: [message.to], messageId: `message-${sentMessages.length}` };
    },
  };
  const message = {
    from: "quotes@unipackauto.in",
    subject: "Unipackauto Spare Parts Quote",
    text: "Quotation details and totals",
    html: "<p>Quotation details and totals</p>",
  };

  const result = await deliverEmailToRecipients(transporter, message, [
    "sales@unipackauto.in",
    "customer@example.com",
  ]);

  assert.deepEqual(sentMessages, [
    { ...message, to: "sales@unipackauto.in" },
    { ...message, to: "customer@example.com" },
  ]);
  assert.deepEqual(result.accepted, ["sales@unipackauto.in", "customer@example.com"]);
  assert.equal(result.deliveries.length, 2);
});

test("can deliver the generated quotation PDF attachment to each selected recipient", async () => {
  const sentMessages = [];
  const transporter = {
    async sendMail(message) {
      sentMessages.push(message);
      return { accepted: [message.to] };
    },
  };
  const pdf = Buffer.from("%PDF-1.4 test quotation");
  const quotationEmail = buildSparePartsQuotationEmail(
    { id: "request-123" },
    calculateQuotationTotals([{ name: "Roller", quantity: 1, unitPrice: 100 }]),
    "UPK/Spare/Quote/Nov-26/request-123",
    new Date("2026-11-03T00:00:00.000Z"),
    pdf
  );
  const message = {
    subject: quotationEmail.subject,
    text: quotationEmail.text,
    html: quotationEmail.html,
    attachments: quotationEmail.attachments,
  };

  await deliverEmailToRecipients(transporter, message, [
    "owner@unipackauto.in",
    "customer@example.com",
  ]);

  assert.equal(sentMessages.length, 2);
  for (const sentMessage of sentMessages) {
    assert.equal(sentMessage.attachments.length, 1);
    assert.equal(sentMessage.attachments[0].filename, "UPK-Spare-Quote-Nov-26-request-123.pdf");
    assert.equal(sentMessage.attachments[0].contentType, "application/pdf");
    assert.equal(sentMessage.attachments[0].content, pdf);
  }
});

test("sends the quotation page and PDF to the customer without their original message or attachment", async () => {
  const sentMessages = [];
  const originalCreateTransport = nodemailer.createTransport;
  const originalEnvironment = Object.fromEntries(
    ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM", "GMAIL_USER", "GMAIL_APP_PASSWORD", "ADMIN_EMAIL"]
      .map((key) => [key, process.env[key]])
  );
  nodemailer.createTransport = () => ({
    async sendMail(message) {
      sentMessages.push(message);
      return { accepted: [message.to], messageId: "owner-delivery" };
    },
  });
  Object.assign(process.env, {
    SMTP_HOST: "smtp.example.com",
    SMTP_USER: "owner@unipackauto.in",
    SMTP_PASS: "test-password",
    EMAIL_FROM: "quotes@unipackauto.in",
  });
  delete process.env.GMAIL_USER;
  delete process.env.GMAIL_APP_PASSWORD;
  delete process.env.ADMIN_EMAIL;

  try {
    const pdf = Buffer.from("%PDF-1.4 test quotation");
    const quote = {
      id: "request-123",
      quoteType: "sparePart",
      company: "Example Packaging",
      contactName: "A. Customer",
      email: "customer@example.com",
      phone: "+91 98765 43210",
      city: "Bhiwadi",
      state: "Rajasthan",
      message: "Please confirm compatibility with model UPA-100.",
      attachment: {
        name: "customer-drawing.pdf",
        url: "https://files.example.com/customer-drawing.pdf",
      },
      parts: [],
    };
    const result = await sendFinalQuotation(
      quote,
      calculateQuotationTotals([{ name: "Roller", quantity: 1, unitPrice: 100 }]),
      {
        quotationNumber: "UPK/Spare/Quote/Nov-26/request-123",
        issuedAt: new Date("2026-11-03T00:00:00.000Z"),
        quotationPdf: pdf,
      }
    );

    assert.equal(sentMessages.length, 2);
    const ownerMessage = sentMessages.find((message) => message.to === "owner@unipackauto.in");
    const customerMessage = sentMessages.find((message) => message.to === "customer@example.com");
    assert.ok(ownerMessage);
    assert.ok(customerMessage);
    assert.match(ownerMessage.text, /Please confirm compatibility with model UPA-100\./);
    assert.match(ownerMessage.text, /https:\/\/files\.example\.com\/customer-drawing\.pdf/);
    assert.match(customerMessage.html, /Spare Part Quotation/);
    assert.doesNotMatch(customerMessage.text, /Please confirm compatibility with model UPA-100/);
    assert.doesNotMatch(customerMessage.html, /Please confirm compatibility with model UPA-100/);
    assert.doesNotMatch(customerMessage.text, /customer-drawing\.pdf|https:\/\/files\.example\.com/);
    assert.doesNotMatch(customerMessage.html, /customer-drawing\.pdf|https:\/\/files\.example\.com/);
    for (const message of [ownerMessage, customerMessage]) {
      assert.equal(message.attachments.length, 1);
      assert.equal(message.attachments[0].content, pdf);
    }
    assert.deepEqual(result.accepted, ["owner@unipackauto.in", "customer@example.com"]);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("deduplicates a customer who is also the configured quotation owner", async () => {
  const sentMessages = [];
  const transporter = {
    async sendMail(message) {
      sentMessages.push(message);
      return { accepted: [message.to] };
    },
  };

  await deliverEmailToRecipients(transporter, { subject: "Quote" }, [
    "sales@unipackauto.in",
    "SALES@UNIPACKAUTO.IN",
  ]);

  assert.equal(sentMessages.length, 1);
});

test("attempts delivery to both recipients and reports partial delivery failures", async () => {
  const attemptedRecipients = [];
  const transporter = {
    async sendMail(message) {
      attemptedRecipients.push(message.to);
      if (message.to === "customer@example.com") {
        throw Object.assign(new Error("Customer mailbox unavailable"), { code: "ECONNECTION" });
      }
      return { accepted: [message.to] };
    },
  };

  await assert.rejects(
    deliverEmailToRecipients(transporter, { subject: "Quote" }, [
      "sales@unipackauto.in",
      "customer@example.com",
    ]),
    (error) => {
      assert.equal(error.code, "RECIPIENT_DELIVERY_FAILED");
      assert.deepEqual(error.deliverySuccesses, ["sales@unipackauto.in"]);
      assert.match(describeEmailFailure(error), /customer@example\.com/);
      assert.match(describeEmailFailure(error), /SMTP server/);
      return true;
    }
  );
  assert.deepEqual(attemptedRecipients, ["sales@unipackauto.in", "customer@example.com"]);
});

test("builds a simple customer submission confirmation without request details or PDF links", () => {
  const email = buildQuoteRequestConfirmationEmail({
    id: "request-123",
    company: "Example Packaging",
    contactName: "A. Customer",
    email: "customer@example.com",
  });
  assert.equal(email.subject, "We received your spare parts quotation request");
  assert.match(email.text, /We have received the spare parts quotation request/);
  assert.match(email.text, /Request ID: request-123/);
  assert.doesNotMatch(email.text, /Grand Total|Discount|PDF|View or download/i);
  assert.doesNotMatch(email.html, /href=.*quotation|application\/pdf/i);
  assert.equal("attachments" in email, false);
});

test("builds a complete owner notification with customer and requested spare-part details", () => {
  const totals = calculateQuotationTotals([
    {
      name: "Feed roller",
      machine: "Wrapping Machine / UPA-100",
      itemCode: "FR-01",
      quantity: 3,
      unitPrice: 200,
    },
  ]);
  const email = buildQuoteRequestOwnerEmail({
    id: "request-123",
    company: "Example Packaging",
    contactName: "A. Customer",
    email: "customer@example.com",
    phone: "+91 98765 43210",
    city: "Bhiwadi",
    state: "Rajasthan",
    message: "Please confirm availability.",
    parts: [{
      partName: "Feed roller",
      machine: "Wrapping Machine / UPA-100",
      itemCode: "FR-01",
      quantity: 3,
    }],
    attachment: {
      name: "machine-label.jpg",
      url: "https://files.example.com/machine-label.jpg",
    },
  }, totals);

  assert.match(email.subject, /New spare parts quotation request/);
  for (const value of [
    "request-123",
    "Example Packaging",
    "A. Customer",
    "customer@example.com",
    "+91 98765 43210",
    "Bhiwadi, Rajasthan",
    "Feed roller",
    "Wrapping Machine / UPA-100",
    "FR-01",
    "Quantity: 3 | Unit price: ₹200.00 | Line total: ₹600.00",
    "Net Total: ₹600.00",
    "GST @ 18%: ₹108.00",
    "Estimated gross total including GST: ₹708.00",
    "final quotation and item-wise discounts will be confirmed",
    "Commercial guidelines:",
    "Freight Charges: Extra, as applicable.",
    "Please confirm availability.",
    "machine-label.jpg",
    "https://files.example.com/machine-label.jpg",
  ]) {
    assert.ok(email.text.includes(value), `expected owner email to contain: ${value}`);
  }
  assert.doesNotMatch(email.text, /Grand Total|Discount \(|Discount:|application\/pdf/i);
  assert.match(email.html, /₹600\.00/);
  assert.match(email.html, /₹108\.00/);
  assert.match(email.html, /₹708\.00/);
  assert.match(email.html, /Commercial guidelines/);
  assert.equal("attachments" in email, false);
});

test("rejects an invalid customer email before attempting SMTP delivery", async () => {
  await assert.rejects(
    sendQuoteRequestNotification({ quoteType: "sparePart", email: "not-an-email" }),
    { status: 400, message: "A valid customer email address is required for the quotation." }
  );
});

test("does not send new machine quote notifications", async () => {
  await assert.rejects(
    sendQuoteRequestNotification({ quoteType: "machine" }),
    /Only spare-part quote notifications are supported/
  );
});

test("retains custom SMTP configuration when Gmail credentials are not set", () => {
  const config = getEmailConfiguration({
    ADMIN_EMAIL: "sales@unipackauto.in",
    EMAIL_FROM: "quotes@unipackauto.in",
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "sales@unipackauto.in",
    SMTP_PASS: "smtp-password",
  });

  assert.deepEqual(config.transport, {
    host: "smtp.example.com",
    port: 465,
    secure: true,
    auth: { user: "sales@unipackauto.in", pass: "smtp-password" },
  });
  assert.equal(config.to, "sales@unipackauto.in");
});

test("calculates item totals, subtotal, 18% GST, and grand total in integer paise", () => {
  const totals = calculateQuotationTotals([
    { name: "Feed roller", itemCode: "FR-01", quantity: 2, unitPrice: 2500 },
    { name: "Drive belt", itemCode: "DB-02", quantity: 2, unitPrice: 2500 },
  ]);

  assert.deepEqual(totals.items.map((item) => item.totalPaise), [500000, 500000]);
  assert.equal(totals.subtotalPaise, 1000000);
  assert.equal(totals.gstPaise, 180000);
  assert.equal(totals.grandTotalPaise, 1180000);
  assert.equal(formatINR(totals.subtotalPaise), "₹10,000.00");
  assert.equal(formatINR(totals.gstPaise), "₹1,800.00");
  assert.equal(formatINR(totals.grandTotalPaise), "₹11,800.00");
});

test("applies each item's percentage discount before calculating subtotal and GST", () => {
  const totals = calculateQuotationTotals([
    { name: "Feed roller", quantity: 2, unitPrice: 200, discountPercentage: 10 },
    { name: "Drive belt", quantity: 1, unitPrice: 100, discountPercentage: 20 },
  ]);
  assert.deepEqual(totals.items.map((item) => item.totalPaise), [40000, 10000]);
  assert.deepEqual(totals.items.map((item) => item.discountPaise), [4000, 2000]);
  assert.deepEqual(totals.items.map((item) => item.netTotalPaise), [36000, 8000]);
  assert.equal(totals.subtotalPaise, 44000);
  assert.equal(totals.gstPaise, 7920);
  assert.equal(totals.finalTotalPaise, 51920);
});

test("final quotation email includes item discounts and the GST-inclusive total", () => {
  const quote = {
    id: "request-123",
    company: "Example Packaging",
    contactName: "A. Customer",
    email: "customer@example.com",
    phone: "+91 98765 43210",
    city: "Bhiwadi",
    state: "Rajasthan",
    parts: [],
  };
  const totals = calculateQuotationTotals([{
    name: "Feed roller",
    itemCode: "FR-01",
    quantity: 1,
    unitPrice: 200,
    discountPercentage: 10,
  }]);
  const email = buildSparePartsQuotationEmail(
    quote,
    totals,
    "UPK/Spare/Quote/Oct-26/request-123",
    new Date("2026-10-29T00:00:00.000Z")
  );

  assert.match(email.text, /Discount Amount \(₹\)/);
  assert.match(email.text, /₹200\.00 \| 10\.00% \| -₹20\.00 \| ₹180\.00/);
  assert.match(email.text, /Total: ₹180\.00/);
  assert.doesNotMatch(email.text, /Subtotal after item discounts/);
  assert.match(email.text, /GST @ 18%: ₹32\.40/);
  assert.match(email.text, /Final Amount Including GST: ₹212\.40/);
  assert.match(email.html, /Discount Amount \(₹\)/);
  assert.match(email.html, /Final Amount Including GST/);
  assert.doesNotMatch(email.text, /Line Total/);
  assert.doesNotMatch(email.html, /Line Total/);
  assert.match(email.html, /₹200\.00/);
  assert.match(email.html, /₹20\.00/);
  assert.match(email.html, /₹180\.00/);
  assert.match(email.html, /₹32\.40/);
  assert.match(email.html, /₹212\.40/);
  assert.doesNotMatch(email.text, /View or download|quotation PDF/i);
  assert.doesNotMatch(email.html, /View or download|quotation PDF/i);
  assert.equal("attachments" in email, false);

});

test("rejects item discount percentages above 100", () => {
  assert.throws(
    () => calculateQuotationTotals([{
      name: "Part",
      quantity: 1,
      unitPrice: 200,
      discountPercentage: 100.01,
    }]),
    /discount percentage must be from 0 to 100/
  );
});

test("generates a valid multi-page PDF with per-item discount and GST breakdown", () => {
  const issuedAt = new Date("2026-10-12T12:00:00.000Z");
  const quote = {
    id: "507f1f77bcf86cd799439011",
    company: "Example Packaging",
    contactName: "A. Customer",
    email: "customer@example.com",
    phone: "+91 98765 43210",
    city: "Bhiwadi",
    state: "Rajasthan",
    quotation: { number: "UPK/Spare/Quote/Oct-26/d799439011", sentAt: issuedAt },
  };
  const items = Array.from({ length: 90 }, (_, index) => ({
    name: `Part ${index + 1}`,
    itemCode: `P-${index + 1}`,
    quantity: 1,
    uom: "Nos",
    unitPrice: 100,
  }));
  const totals = calculateQuotationTotals(items.map((item) => ({
    ...item,
    discountPercentage: 10,
  })));
  const pdf = buildQuotationPdf(quote, totals);
  const content = pdf.toString("latin1");
  const startXref = Number(content.match(/startxref\n(\d+)/)?.[1]);
  const pageCount = Number(content.match(/\/Count (\d+)/)?.[1]);
  assert.ok(pdf.subarray(0, 8).toString("ascii").startsWith("%PDF-1.4"));
  assert.ok(pageCount > 1);
  assert.equal(pdf.subarray(startXref, startXref + 4).toString("ascii"), "xref");
  assert.match(content, /\(Total Quantity\)/);
  assert.match(content, /\(90\) Tj/);
  assert.match(content, /\(Total\)/);
  assert.doesNotMatch(content, /Subtotal/);
  assert.match(content, /Rs 8,100\.00/);
  assert.match(content, /GST \\\(18%\\\)/);
  assert.match(content, /Rs 1,458\.00/);
  assert.match(content, /Discount/);
  assert.match(content, /10\.00%/);
  assert.match(content, /10\.00/);
  assert.match(content, /90\.00/);
  assert.match(content, /Final Amount/);
  assert.match(content, /Rs 9,558\.00/);
  assert.equal(content.split("(Total Quantity)").length - 1, 1);
  assert.equal(content.split("(Total)").length - 1, 1);
  const gstLabel = "GST \\(18%\\)";
  assert.equal(content.split(gstLabel).length - 1, 1);
  assert.equal(content.split("(Final Amount)").length - 1, 1);
  assert.ok(content.indexOf("(Total)") < content.indexOf(gstLabel));
  assert.ok(content.indexOf(gstLabel) < content.indexOf("(Final Amount)"));
  assert.doesNotMatch(content, /0\.98 0\.94 0\.77 rg/);
  assert.match(content, /\(1 Nos\)/);
  assert.match(content, /P-1/);
  assert.match(content, /Part 90/);
  assert.match(content, /100\.00/);
  assert.match(content, /SPARE PARTS QUOTATION/);
  assert.equal(content.split("(UNIPACKAUTO INDIA PRIVATE LIMITED)").length - 1, pageCount);
  assert.match(content, /S\.No\./);
  assert.match(content, /Item Name/);
  assert.match(content, /Unit Price/);
  assert.match(content, /Quantity/);
  assert.match(content, /RAJ: 08AACCU9248D1Z6/);
  assert.match(content, /HR: 06AACCU9248D1ZA/);
  assert.match(content, /CIN: U29268HR2021PTC097744/);
  assert.match(content, /Discount Amount/);
  assert.match(content, /Net Total/);
  assert.match(content, /Account No\.: 174405500608/);
  assert.match(content, /IFSC Code: ICIC0001744/);
  assert.match(content, /Validity: This quotation is valid for 30 days/);
  assert.match(content, /This quotation is based on the specifications/);
  assert.match(content, /Place & PO: UNIPACKAUTO INDIA PRIVATE LIMITED/);
  assert.match(content, /Plot-02, Behind Shiv Shakti Oil Mill/);
  assert.match(content, /UDYAM: UDYAM-HR-14-00137/);
  assert.match(content, /Email: uniquepackagingandautomation@gmail.com; info@unipackauto.in/);
  assert.match(content, /Website: www.unipackauto.in \/ www.unipackauto.com/);
  assert.match(content, /Call: 9215521314, 9991226074, 7232001235/);
  assert.match(content, /Authorised Signatory/);
  assert.match(content, /For UNIPACKAUTO INDIA PVT\. LTD\./);
  assert.match(content, /\/Subtype \/Image .*\/Filter \/DCTDecode/);
  assert.equal(content.split("(SPARE PARTS QUOTATION)").length - 1, pageCount);
  assert.equal(content.split("(TERMS & CONDITIONS)").length - 1, pageCount);
  assert.equal(content.split("(BANK DETAILS)").length - 1, pageCount);
});

test("rounds unit prices to paise before multiplying quantities", () => {
  const totals = calculateQuotationTotals([
    { name: "Precision part", quantity: 3, unitPrice: 1.005 },
  ]);
  assert.equal(totals.items[0].unitPricePaise, 101);
  assert.equal(totals.subtotalPaise, 303);
  assert.equal(totals.gstPaise, 55);
  assert.equal(totals.grandTotalPaise, 358);
});

test("rounds fractional paise without shifting leading zeroes", () => {
  const totals = calculateQuotationTotals([
    { name: "Low-price part", quantity: 1, unitPrice: 0.004 },
  ]);
  assert.equal(totals.items[0].unitPricePaise, 0);
  assert.equal(totals.grandTotalPaise, 0);
});

test("rejects invalid quotation quantities and prices", () => {
  assert.throws(
    () => calculateQuotationTotals([{ name: "Part", quantity: 0, unitPrice: 10 }]),
    /quantity must be a whole number/
  );
  assert.throws(
    () => calculateQuotationTotals([{ name: "Part", quantity: 1, unitPrice: -1 }]),
    /price must be a valid non-negative number/
  );
});

test("builds the branded spare-parts quotation email with request details and supplied terms", () => {
  const issuedAt = new Date("2026-10-12T12:00:00.000Z");
  const quote = {
    id: "507f1f77bcf86cd799439011",
    company: "Example Packaging",
    contactName: "A. Customer",
    email: "customer@example.com",
    phone: "+91 98765 43210",
    city: "Bhiwadi",
    state: "Rajasthan",
    parts: [],
  };
  const items = [
    { name: "Feed roller", machine: "Wrapping Machine / UPA-100", quantity: 2, unitPrice: 2500 },
    { name: "Drive belt", machine: "Cartoning Machine", quantity: 1, unitPrice: 500 },
  ];
  const totals = calculateQuotationTotals(items);
  const quotationNumber = createQuotationNumber(quote.id, issuedAt);
  const email = buildSparePartsQuotationEmail(quote, totals, quotationNumber, issuedAt);

  assert.equal(quotationNumber, "UPK/Spare/Quote/Oct-26/d799439011");
  assert.equal(
    email.subject,
    `Unipackauto Spare Parts Quote - ${quotationNumber}`
  );
  for (const value of [
    "Spare Part Quotation",
    "Company: Example Packaging",
    "Email: customer@example.com",
    "Location: Bhiwadi, Rajasthan",
    "Request ID: 507f1f77bcf86cd799439011",
    "Contact: A. Customer",
    "Phone: +91 98765 43210",
    "Dear Sir/Madam,",
    "Please find below our offer for the required spare parts:",
    "12 October 2026",
    "GST: 18% included in the quoted total.",
    "Freight Charges: Extra, as applicable.",
    "100% advance payment against the proforma invoice.",
    "UNIPACKAUTO INDIA PRIVATE LIMITED",
    "174405500608",
    "ICIC0001744",
    "9215521314, 7232001235, 9991226074",
    "info@unipackauto.in",
    "services.upa@gmail.com",
    "uniquepackagingandautomation@gmail.com",
  ]) {
    assert.ok(email.text.includes(value), `expected text email to contain: ${value}`);
  }
  for (const value of [
    "Example Packaging",
    "A. Customer",
    "customer@example.com",
    "+91 98765 43210",
    "Bhiwadi, Rajasthan",
    "12 October 2026",
    "UPK/Spare/Quote/Oct-26/d799439011",
    "Company Name",
    "Spare Part Description",
    "Machine / Application",
    "Total",
    "GST @ 18%",
    "Discount (%)",
    "Discount Amount",
    "Net Price",
    "Final Amount Including GST",
    "₹5,500.00",
    "₹990.00",
    "₹6,490.00",
    "UNIPACKAUTO INDIA PRIVATE LIMITED",
    "174405500608",
    "ICIC0001744",
    "Tapukera",
    "9215521314, 7232001235, 9991226074",
    "info@unipackauto.in",
    "services.upa@gmail.com",
    "uniquepackagingandautomation@gmail.com",
  ]) {
    assert.ok(email.html.includes(value), `expected HTML email to contain: ${value}`);
  }
  assert.doesNotMatch(email.html, /View or download quotation PDF/);
  assert.doesNotMatch(email.text, /View or download your quotation PDF/);
  assert.doesNotMatch(email.html, /Line Total/);
  assert.doesNotMatch(email.text, /Line Total/);
  assert.equal("attachments" in email, false);
  assert.ok(
    email.html.indexOf("Company Name") < email.html.indexOf("Dear Sir/Madam,"),
    "customer details should appear before the greeting"
  );
  assert.ok(
    email.html.indexOf("Dear Sir/Madam,") < email.html.indexOf("Commercial Terms &amp; Conditions"),
    "the greeting and quotation should appear before the commercial terms"
  );
  assert.match(email.html, /<strong[^>]*>GST:<\/strong> 18% included in the quoted total\./);
  assert.match(email.html, /<strong[^>]*>Freight Charges:<\/strong> Extra, as applicable\./);
  assert.match(email.html, /<strong[^>]*>Payment Terms:<\/strong> 100% advance payment against the proforma invoice\./);
  assert.match(email.html, /<strong[^>]*>Dispatch:<\/strong> The spare parts will be dispatched after receipt of payment confirmation\./);
  assert.match(email.html, /<strong[^>]*>Technical Support:<\/strong> Our technical team will contact you, if required, to discuss your requirements and provide further assistance\./);
});
