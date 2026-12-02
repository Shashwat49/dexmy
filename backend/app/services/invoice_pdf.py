from datetime import datetime
from io import BytesIO
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


GREEN = colors.HexColor("#1F392D")
RED = colors.HexColor("#E4271C")
GOLD = colors.HexColor("#D8A83E")
MUTED = colors.HexColor("#66756D")


def invoice_number_for_payment(payment) -> str:
    """Return the stable, human-readable invoice reference for a payment."""
    created_at = payment.created_at
    invoice_year = created_at.year if isinstance(created_at, datetime) else "NA"
    payment_reference = str(payment.id).replace("-", "").upper()
    return f"DEX-{invoice_year}-{payment_reference}"


def render_payment_invoice(payment, *, payer_name: str, student_name: str | None) -> bytes:
    """Render an invoice from persisted payment fields without recomputing totals or taxes."""
    output = BytesIO()
    page_width, page_height = A4
    pdf = canvas.Canvas(output, pagesize=A4, pageCompression=1)
    invoice_number = invoice_number_for_payment(payment)
    pdf.setTitle(f"Dexmy invoice {invoice_number}")
    pdf.setAuthor("Dexmy")

    margin = 52
    logo_path = Path(__file__).resolve().parents[3] / "frontend" / "public" / "dexmy-logo-bg-removed.png"
    if logo_path.is_file():
        pdf.drawImage(ImageReader(str(logo_path)), margin, page_height - 97, width=130, height=40, preserveAspectRatio=True, mask="auto", anchor="sw")
    else:
        pdf.setFillColor(GREEN)
        pdf.setFont("Helvetica-Bold", 23)
        pdf.drawString(margin, page_height - 76, "DEXMY")

    pdf.saveState()
    pdf.setFillColor(colors.HexColor("#E8ECE9"))
    pdf.setFont("Helvetica-Bold", 58)
    pdf.translate(page_width / 2, page_height / 2)
    pdf.rotate(35)
    pdf.drawCentredString(0, 0, "DEXMY")
    pdf.restoreState()

    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica-Bold", 24)
    pdf.drawRightString(page_width - margin, page_height - 74, "INVOICE")
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 9)
    pdf.drawRightString(page_width - margin, page_height - 93, "Payment record")

    top = page_height - 142
    pdf.setStrokeColor(GOLD)
    pdf.setLineWidth(2)
    pdf.line(margin, top, page_width - margin, top)

    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica-Bold", 9)
    pdf.drawString(margin, top - 29, "INVOICE REFERENCE")
    pdf.drawString(margin, top - 65, "ISSUED")
    pdf.drawString(page_width / 2, top - 29, "PAYMENT STATUS")
    pdf.drawString(page_width / 2, top - 65, "PAYMENT METHOD")
    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica", 10)
    pdf.drawString(margin, top - 44, invoice_number)
    created_at = payment.created_at
    issued = created_at.isoformat(timespec="seconds") if isinstance(created_at, datetime) else str(created_at or "Not recorded")
    pdf.drawString(margin, top - 80, issued)
    status_value = getattr(payment.status, "value", payment.status)
    provider_value = getattr(payment.provider, "value", payment.provider)
    pdf.drawString(page_width / 2, top - 44, str(status_value).upper())
    pdf.drawString(page_width / 2, top - 80, str(provider_value).title())

    section_y = top - 132
    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica-Bold", 11)
    pdf.drawString(margin, section_y, "BILLED TO")
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 10)
    pdf.drawString(margin, section_y - 19, payer_name or "Account holder")
    pdf.drawString(margin, section_y - 36, f"Student: {student_name}" if student_name else "Student: Not recorded")

    row_top = section_y - 82
    pdf.setFillColor(GREEN)
    pdf.roundRect(margin, row_top - 29, page_width - 2 * margin, 32, 5, fill=1, stroke=0)
    pdf.setFillColor(colors.white)
    pdf.setFont("Helvetica-Bold", 9)
    pdf.drawString(margin + 12, row_top - 18, "DESCRIPTION")
    pdf.drawRightString(page_width - margin - 12, row_top - 18, "AMOUNT")

    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica", 10)
    pdf.drawString(margin + 12, row_top - 53, "Tutoring package payment")
    if payment.package_class_count is not None:
        pdf.setFillColor(MUTED)
        pdf.setFont("Helvetica", 9)
        pdf.drawString(margin + 12, row_top - 69, f"Purchased class count: {payment.package_class_count}")

    amount = f"{payment.currency} {payment.amount}"
    original_amount = payment.original_amount if getattr(payment, "original_amount", None) is not None else payment.amount
    discount_amount = payment.discount_amount if getattr(payment, "discount_amount", None) is not None else 0
    discount_percent = payment.discount_percent if getattr(payment, "discount_percent", None) is not None else 0
    original_text = f"{payment.currency} {original_amount}"
    discount_text = f"- {payment.currency} {discount_amount}"

    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 9)
    pdf.drawString(margin + 12, row_top - 88, "Original package price")
    pdf.drawRightString(page_width - margin - 12, row_top - 88, original_text)
    if float(discount_amount or 0) > 0:
        pdf.setFillColor(RED)
        pdf.drawString(margin + 12, row_top - 105, f"Package discount ({discount_percent}%)")
        pdf.drawRightString(page_width - margin - 12, row_top - 105, discount_text)

    total_y = row_top - 145
    pdf.setStrokeColor(colors.HexColor("#DCE3DE"))
    pdf.setLineWidth(0.8)
    pdf.line(page_width - margin - 205, total_y + 20, page_width - margin, total_y + 20)
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 10)
    pdf.drawString(page_width - margin - 205, total_y, "Total recorded")
    pdf.setFillColor(RED)
    pdf.setFont("Helvetica-Bold", 15)
    pdf.drawRightString(page_width - margin, total_y, amount)

    provider_reference = payment.provider_payment_id or payment.provider_order_id
    if provider_reference:
        pdf.setFillColor(MUTED)
        pdf.setFont("Helvetica", 8)
        pdf.drawString(margin, 84, f"Provider reference: {provider_reference}")
    pdf.setStrokeColor(GOLD)
    pdf.setLineWidth(1)
    pdf.line(margin, 67, page_width - margin, 67)
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 8)
    pdf.drawCentredString(page_width / 2, 50, "Generated from Dexmy's recorded payment details. No taxes or additional charges are stated.")
    pdf.showPage()
    pdf.save()
    return output.getvalue()


def render_package_order_invoice(order, payments, *, payer_name: str, student_name: str | None, package_lines: list[dict]) -> bytes:
    """Render one invoice for a consolidated package order using its persisted totals."""
    output = BytesIO()
    page_width, page_height = A4
    pdf = canvas.Canvas(output, pagesize=A4, pageCompression=1)
    order_ref = str(order.id).replace("-", "").upper()
    created_at = order.created_at
    invoice_year = created_at.year if isinstance(created_at, datetime) else "NA"
    invoice_number = f"DEX-{invoice_year}-ORD-{order_ref}"
    pdf.setTitle(f"Dexmy invoice {invoice_number}")
    pdf.setAuthor("Dexmy")
    margin = 52
    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica-Bold", 23)
    pdf.drawString(margin, page_height - 76, "DEXMY")
    pdf.setFont("Helvetica-Bold", 24)
    pdf.drawRightString(page_width - margin, page_height - 74, "INVOICE")
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 9)
    pdf.drawRightString(page_width - margin, page_height - 93, "Consolidated package order")
    top = page_height - 125
    pdf.setStrokeColor(GOLD)
    pdf.setLineWidth(2)
    pdf.line(margin, top, page_width - margin, top)
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica-Bold", 9)
    pdf.drawString(margin, top - 25, "INVOICE REFERENCE")
    pdf.drawString(page_width / 2, top - 25, "ORDER STATUS")
    pdf.drawString(margin, top - 58, "BILLED TO")
    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica", 10)
    pdf.drawString(margin, top - 40, invoice_number)
    pdf.drawString(page_width / 2, top - 40, str(order.status).upper())
    pdf.drawString(margin, top - 75, payer_name or "Account holder")
    pdf.setFillColor(MUTED)
    pdf.drawString(margin, top - 91, f"Student: {student_name}" if student_name else "Student: Not recorded")
    row_top = top - 125
    pdf.setFillColor(GREEN)
    pdf.roundRect(margin, row_top - 28, page_width - 2 * margin, 30, 5, fill=1, stroke=0)
    pdf.setFillColor(colors.white)
    pdf.setFont("Helvetica-Bold", 9)
    pdf.drawString(margin + 10, row_top - 18, "PACKAGE / SUBJECT")
    pdf.drawRightString(page_width - margin - 10, row_top - 18, "CLASSES")
    y = row_top - 48
    pdf.setFillColor(GREEN)
    pdf.setFont("Helvetica", 9)
    for line in package_lines[:18]:
        label = str(line.get("label") or "Tutoring package")[:68]
        pdf.drawString(margin + 10, y, label)
        pdf.drawRightString(page_width - margin - 10, y, str(line.get("class_count") or 0))
        y -= 17
        if y < 190:
            pdf.showPage()
            y = page_height - 70
            pdf.setFillColor(GREEN)
            pdf.setFont("Helvetica", 9)
    if len(package_lines) > 18:
        pdf.setFillColor(MUTED)
        pdf.drawString(margin + 10, y, f"+ {len(package_lines) - 18} additional package line(s)")
        y -= 20
    y -= 12
    pdf.setStrokeColor(colors.HexColor("#DCE3DE"))
    pdf.line(page_width - margin - 220, y, page_width - margin, y)
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 9)
    currency = order.currency
    pdf.drawString(page_width - margin - 220, y - 18, "Original package total")
    pdf.drawRightString(page_width - margin, y - 18, f"{currency} {order.original_amount}")
    pdf.drawString(page_width - margin - 220, y - 36, f"Package discount ({order.discount_percent}%)")
    pdf.drawRightString(page_width - margin, y - 36, f"- {currency} {order.discount_amount}")
    pdf.setFillColor(RED)
    pdf.setFont("Helvetica-Bold", 14)
    pdf.drawString(page_width - margin - 220, y - 64, "Total paid")
    pdf.drawRightString(page_width - margin, y - 64, f"{currency} {order.amount}")
    pdf.setFillColor(MUTED)
    pdf.setFont("Helvetica", 8)
    pdf.drawCentredString(page_width / 2, 48, f"Order reference: {order.id} · Generated from Dexmy's recorded payment details.")
    pdf.save()
    return output.getvalue()
