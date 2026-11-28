import { WHATSAPP_NUMBER } from "./contact.js";

export function buildSchedulingMessage(packages) {
  const entries = (Array.isArray(packages) ? packages : []).map((item, index) => {
    const total = Math.max(0, Number(item.total_classes || 0));
    const scheduled = Math.max(0, Number(item.classes_scheduled_total || 0));
    const remaining = Math.max(0, total - scheduled);
    const subject = item.selected_subject_name
      || item.subjects?.find((entry) => Number(entry.id) === Number(item.selected_subject_id))?.name
      || "Not specified";
    return [
      `${index + 1}. ${item.package_name || "Tutoring package"}`,
      `Student: ${item.student_name || "Not specified"}`,
      `Registered email: ${item.student_email || "Not specified"}`,
      `Subject: ${subject}`,
      `Classes purchased: ${total}`,
      `Classes already scheduled: ${scheduled}`,
      `Classes to schedule: ${remaining}`,
      `Purchase reference: ${item.payment_id || item.id}`,
    ].join("\n");
  });

  return [
    "Hello Dexmy team,",
    "",
    "I have purchased the following package(s) and would like help scheduling the remaining classes:",
    "",
    ...entries.flatMap((entry) => [entry, ""]),
    "Please help me schedule these classes. Thank you.",
  ].join("\n").trim();
}

export function buildSchedulingWhatsAppUrl(packages) {
  const message = buildSchedulingMessage(packages);
  return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}
