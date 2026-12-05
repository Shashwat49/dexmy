import io

from app.services.notes_service import compile_classroom_notes_pdf


def test_compile_notes_pdf_from_json_only_whiteboard_page():
    pdf = compile_classroom_notes_pdf(
        [{
            "image_stream": None,
            "overlay_strokes": True,
            "strokes": [
                {
                    "id": "stroke-1",
                    "tool": "pen",
                    "color": "#1f2937",
                    "width": 4,
                    "points": [{"x": 100, "y": 120}, {"x": 500, "y": 360}],
                },
                {
                    "id": "stroke-2",
                    "tool": "text",
                    "color": "#111827",
                    "width": 3,
                    "text": "Class notes",
                    "points": [{"x": 200, "y": 200}],
                },
            ],
        }],
        student_email="student@example.com",
    )

    assert pdf.startswith(b"%PDF")
    assert len(pdf) > 500


def test_compile_notes_pdf_without_overlay_keeps_rendered_capture():
    image = io.BytesIO()
    from reportlab.pdfgen import canvas
    canvas.Canvas(image, pagesize=(320, 180)).save()
    image.seek(0)

    pdf = compile_classroom_notes_pdf(
        [{"image_stream": image, "overlay_strokes": False, "strokes": []}]
    )

    assert pdf.startswith(b"%PDF")
