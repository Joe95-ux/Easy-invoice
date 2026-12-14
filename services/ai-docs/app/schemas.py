import re
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

_MONEY_CHARS = re.compile(r"[^0-9.\-]")


def _blank_to_none(value: Optional[str]) -> Optional[str]:
    if value is None:
        return None
    trimmed = value.strip()
    return trimmed or None


def _parse_number(value: object) -> Optional[float]:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        return number if number == number else None  # NaN check
    if isinstance(value, str):
        cleaned = _MONEY_CHARS.sub("", value.strip().replace(",", ""))
        if cleaned in {"", ".", "-", "-."}:
            return None
        try:
            return float(cleaned)
        except ValueError:
            return None
    return None


class LineItem(BaseModel):
    description: str
    quantity: float = Field(default=1, gt=0)
    unit_price: float = Field(default=0, ge=0)
    amount: float = Field(default=0, ge=0)

    @field_validator("description", mode="before")
    @classmethod
    def description_fallback(cls, value: object) -> object:
        if isinstance(value, str) and value.strip():
            return value.strip()
        return "Item"

    @field_validator("quantity", mode="before")
    @classmethod
    def quantity_positive(cls, value: object) -> object:
        number = _parse_number(value)
        if number is None:
            return 1
        return number if number > 0 else 1

    @field_validator("unit_price", "amount", mode="before")
    @classmethod
    def nonnegative_money(cls, value: object) -> object:
        number = _parse_number(value)
        if number is None:
            return 0
        return max(number, 0)

    @model_validator(mode="after")
    def fill_amount(self) -> "LineItem":
        computed = round(self.quantity * self.unit_price, 2)
        if self.amount <= 0 and computed > 0:
            return self.model_copy(update={"amount": computed})
        return self


class DraftSection(BaseModel):
    title: str = ""
    items: list[LineItem] = Field(min_length=1)

    @field_validator("title", mode="before")
    @classmethod
    def title_fallback(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip()[:120]
        return ""


class InvoiceDraft(BaseModel):
    client_name: str = "Client"
    client_email: Optional[str] = None
    client_phone: Optional[str] = None
    client_address: Optional[str] = None
    currency: str = ""
    issue_date: Optional[str] = None
    due_date: Optional[str] = None
    notes: Optional[str] = None
    tax_rate: float = Field(default=0, ge=0, le=1)
    discount: float = Field(default=0, ge=0)
    sections: list[DraftSection] = Field(default_factory=list)
    line_items: list[LineItem] = Field(default_factory=list)
    detected_language: Optional[str] = None
    confidence: Optional[float] = Field(default=None, ge=0, le=1)

    @model_validator(mode="before")
    @classmethod
    def drop_empty_sections(cls, data: object) -> object:
        if not isinstance(data, dict):
            return data
        sections = data.get("sections")
        if isinstance(sections, list):
            cleaned = []
            for section in sections:
                if not isinstance(section, dict):
                    continue
                items = section.get("items")
                if isinstance(items, list) and items:
                    cleaned.append(section)
            return {**data, "sections": cleaned}
        return data

    @field_validator(
        "client_email",
        "client_phone",
        "client_address",
        "notes",
        "issue_date",
        "due_date",
        "detected_language",
        mode="before",
    )
    @classmethod
    def empty_strings_to_none(cls, value: object) -> object:
        if isinstance(value, str):
            return _blank_to_none(value)
        return value

    @field_validator("client_name", mode="before")
    @classmethod
    def client_name_fallback(cls, value: object) -> object:
        if isinstance(value, str) and value.strip():
            return value.strip()
        return "Client"

    @field_validator("currency", mode="before")
    @classmethod
    def normalize_currency(cls, value: object) -> object:
        if isinstance(value, str) and value.strip():
            return value.strip().upper()
        return ""

    @field_validator("tax_rate", mode="before")
    @classmethod
    def normalize_tax_rate(cls, value: object) -> object:
        number = _parse_number(value)
        if number is None:
            return 0
        if number < 0:
            return 0
        # Model sometimes returns 7.5 for 7.5% instead of 0.075.
        if number > 1:
            return round(number / 100, 4)
        return number

    @field_validator("discount", mode="before")
    @classmethod
    def normalize_discount_input(cls, value: object) -> object:
        number = _parse_number(value)
        if number is None or number < 0:
            return 0
        return number

    @field_validator("confidence", mode="before")
    @classmethod
    def normalize_confidence(cls, value: object) -> object:
        if value is None or value == "":
            return None
        number = _parse_number(value)
        if number is None:
            return None
        if number > 1 and number <= 100:
            return round(number / 100, 4)
        if number < 0:
            return 0
        if number > 1:
            return 1
        return number

    @model_validator(mode="after")
    def normalize_sections(self) -> "InvoiceDraft":
        if self.sections:
            flattened = [item for section in self.sections for item in section.items]
            return self.model_copy(update={"line_items": flattened})
        if self.line_items:
            return self.model_copy(
                update={"sections": [DraftSection(title="", items=list(self.line_items))]}
            )
        raise ValueError("At least one line item or section is required")


class ParseInvoiceRequest(BaseModel):
    text: str = Field(min_length=3)
    document_kind: Literal["invoice", "estimate"] = "invoice"
    extraction_mode: Literal["full", "lines_only"] = "full"
    locale_hint: Optional[str] = None
    company_name: Optional[str] = None
    company_currency: Optional[str] = None
    output_language: Optional[str] = "en"
    reference_date: Optional[str] = None
    known_client_name: Optional[str] = None


class ParseDocumentResponse(InvoiceDraft):
    extraction_mode: Literal["full", "lines_only"]
    extraction_method: Literal["text", "vision", "plain_text"]
    warnings: list[str] = Field(default_factory=list)
    source_filename: str


class RenderPdfRequest(BaseModel):
    html: str = Field(min_length=1)
