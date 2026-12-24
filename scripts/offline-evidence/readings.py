"""Manual arithmetic on literal measurements. No generated statements or caller-supplied numbers."""

import hashlib
import json
import re
from decimal import Decimal, localcontext, ROUND_HALF_EVEN
from fractions import Fraction
from pathlib import Path


class MeasurementError(ValueError):
    pass


def require(ok, why):
    if not ok:
        raise MeasurementError(why)


def digest(t):
    return hashlib.sha256(t.encode("utf-8")).hexdigest()


RULES = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()


def version():
    require(
        hashlib.sha256(Path(__file__).read_bytes()).hexdigest() == RULES,
        "复算规则已改变，请重启服务",
    )
    return RULES


# A conservative subset of bare, nonnegative decimal literals with their immediately following unit.
# Deliberately no years, dimensionless counts, affine temperatures, conversions or compound units.
MEASURE = re.compile(
    r"(?<![\w.,+\-−–—])(?P<v>(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,9})?)[ \t\u00a0\u202f]{0,3}(?P<u>GHz|MHz|kHz|Hz|km|cm|mm|ms|min|kg|g|m|s|h|%)(?![\w%²³])"
)
BEFORE = re.compile(
    r"(?:[+\-−–—/÷×=<>≤≥~≈≃±:…⋅·∼∓^]|[0-9][.,]?|\b(?:about|around|approximately|approx\.?|almost|nearly|over|below|under|above|to|between|from|than|at\s+(?:most|least)|up\s+to|roughly|circa|exceeding|exceeds|less\s+than|upwards\s+of)|大约|约|最多|至少|不到|超过|至|近)\s*$",
    re.I,
)
AFTER = re.compile(
    r"^(?:[+\-−–—/%*÷×=<>≤≥~≈≃±…⋅·∼∓^⁻⁺¹²³⁴⁵⁶⁷⁸⁹⁰⁄∕]|(?:to|per|through|or\s+(?:more|less|higher|lower)|CO2|CO₂|percent|points?|annually|yearly)\b|(?:[a-zA-Zμ]+)\s*[-−–^⁻]|(?:s|sec|kg|cm|m|day|days|year|km|mm|mg|h)\s*[0-9]|至|以上|以下|左右)",
    re.I,
)

# Suppress concatenated decade/temperature and mixed-quantity readings. A metric
# prefix ending at whitespace need not be the end of the printed unit.
CONTINUATION = re.compile(
    r"^(?:[A-Z](?:[a-z]?[0-9₂₃₄]*)?|CO[2₂]?|CH[4₄]|N[2₂]O|s|ms|kg|g|Hz|km|cm|mm|m|sec|min|h|ha|mol|yr|day|degrees?|square[d]?|cubic|dry\s+matter|water\s+equivalent|of\s+(?:[CN]|CO[2₂]))\b"
)
COMPARISON = re.compile(
    r"\b(?:within|(?:range|limit|upper\s+bound|lower\s+bound|maximum|minimum|threshold)(?:\s+of)?|about|roughly|around|nearly|approximately|approx\.?|ca\.?|circa|under|over|below|above|exceed(?:s|ed|ing)?|at\s+(?:most|least)|(?:less|more|higher|lower|greater|smaller)\s+than|up\s+to|as\s+(?:much|many|few|little|high|low|large|small|long|short|fast|slow)\s+as|almost|no\s+more\s+than|estimated\s+(?:as|at))\s+(?:(?:the|a|an)\s+)?$",
    re.I,
)


def ambiguous_unit(m, pre, post):
    # Strip only intervening opening punctuation, never words, signs or digits.
    left = pre[-96:].rstrip(" \t\r\n\u00a0\u202f([{\u201c\u2018")
    if not left or BEFORE.search(left) or COMPARISON.search(left + " "):
        return True
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\ufeff]", pre[-5:] + post[:5]):
        return True
    trailing = post.lstrip()[:80]
    if re.match(
        r"^[([{]\s*(?:[±∓−+\-~≈<>≤≥]|\d+(?:\.\d+)?\s*%\s*(?:ci|confidence|credible)\b|(?:ci|confidence|credible)\b)",
        trailing,
        re.I,
    ):
        return True
    if m["u"] == "s" and m["v"] + "s" == m[0]:
        return True
    if CONTINUATION.match(trailing) or COMPARISON.search(pre[-90:]):
        return True
    if re.match(
        r"^(?:[\wμ]+\s+){1,3}(?:(?:per|yearly|annually)\b|\w{1,6}\s*[-−⁻^]\s*[0-9¹²³])",
        trailing,
        re.I,
    ):
        return True
    return False


def extract(item):
    t = item["text"]
    offset = item["start_char"]
    require(
        item.get("original_verified") is True
        and 0 < len(t) <= 1050
        and item["span_sha256"] == digest(t)
        and offset >= 0
        and item["end_char"] == offset + len(t),
        "未核实的原文片段",
    )
    # A flattened PDF does not preserve table columns. Suppress both neighbours,
    # including the neighbours of a clipped or otherwise unsupported measurement.
    candidates = list(MEASURE.finditer(t))
    ambiguous = set()
    for x, y in zip(candidates, candidates[1:]):
        gap = t[x.end() : y.start()]
        if re.fullmatch(r"\s*(?:[|│¦]|or)?\s*", gap, re.I):
            ambiguous.update((x.start(), y.start()))
    matches = []
    for m in candidates:
        a, b = m.span()
        pre, post = t[:a], t[b:]
        if ambiguous_unit(m, pre, post):
            continue
        if a in ambiguous or re.match(r"^\s+(?:\d|[|│¦])", post):
            continue
        if re.match(r"^\s*(?:confidence\b|credible\b|c\.?\s*i(?:s)?\b|置信|可信区间)", post, re.I):
            continue
        if re.search(
            r"(?:\b(?:confidence|credible)\s+(?:interval|level)|\bc\.?\s*i\.?|置信区间)\s*(?:of|=|:)?\s*$",
            pre[-60:],
            re.I,
        ):
            continue
        if not pre.strip() or not post.strip():
            continue
        if not pre[-1].isspace() and pre[-1] not in "([{“‘":
            continue
        if not post[0].isspace() and post[0] not in ".,;:)]}”’。；，":
            continue
        if BEFORE.search(pre[-80:]) or AFTER.search(post.lstrip()[:80]):
            continue
        if post.startswith(".") and len(post) > 1 and post[1].isalnum():
            continue
        if re.search(r"\d(?:\.\d+)?\s*(?:and|or)\s*$", pre[-60:], flags=re.I):
            continue
        if re.search(r"\bbetween\b[^.;]{0,50}$", pre[-60:], flags=re.I):
            continue
        # Never interpret a partial range or uncertainty expression as a definite operand.
        if re.match(r"^\s*(?:\+/-|±|∓|[-–—]|to\b|or\s+\d)", post, flags=re.I):
            continue
        row = {
            k: item[k]
            for k in (
                "work_id",
                "window_id",
                "locator",
                "pdf_sha256",
                "page_sha256",
                "physical_page",
                "span_sha256",
            )
        }
        row.update(
            start_char=offset + a,
            end_char=offset + b,
            literal=m[0],
            literal_sha256=digest(m[0]),
            value=m["v"],
            unit=m["u"],
        )
        row["key"] = digest(
            json.dumps([RULES, row], sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        )
        row["context"] = t[max(0, a - 90) : min(len(t), b + 55)]
        row["context_offset"] = a - max(0, a - 90)
        matches.append(row)
    return matches


def rendered(x):
    with localcontext() as ctx:
        ctx.prec = 72
        raw = Decimal(x.numerator) / Decimal(x.denominator)
        rounded = raw.quantize(Decimal("0.000000000001"), rounding=ROUND_HALF_EVEN)
        label = format(rounded, "f").rstrip("0").rstrip(".") or "0"
        if label == "-0":
            label = "0"
        return label, Fraction(rounded) != x


def calculate(items, decision):
    require(
        type(decision) is dict
        and set(decision)
        == {"left", "right", "conditions_checked", "operation", "readings_version"},
        "只接受两项已核验的来源标识与指定操作",
    )
    require(decision["readings_version"] == version(), "复算版本不匹配，请重新核对")
    require(decision["conditions_checked"] is True, "请先确认两段的研究对象、指标、条件和口径可比")
    op = decision["operation"]
    require(op in ("difference", "absolute_difference", "ratio"), "不支持此运算")
    require(1 <= len(items) <= 5, "请从对照片段中选取读数")
    lookup = {x["key"]: x for m in items for x in extract(m)}
    keys = (decision["left"], decision["right"])
    require(all(type(k) is str and k in lookup for k in keys), "读数已变化或不在原文内")
    a, b = [lookup[k] for k in keys]
    require(a["unit"] == b["unit"], "单位不一致，拒绝计算")
    require(
        (a["pdf_sha256"], a["physical_page"], a["start_char"], a["end_char"])
        != (b["pdf_sha256"], b["physical_page"], b["start_char"], b["end_char"]),
        "请使用两个不同的原文位置",
    )
    x, y = (Fraction(v["value"]) for v in (a, b))
    if op == "ratio":
        require(y != 0, "除数为零，拒绝计算")
        result = x / y
        unit = "倍"
    else:
        result = x - y if op == "difference" else abs(x - y)
        unit = "百分点" if a["unit"] == "%" else a["unit"]
    s, rounded = rendered(result)
    return dict(
        mode="manual_arithmetic",
        answer=None,
        release_answer=False,
        semantic_support="unassessed",
        conditions="user_checked",
        operation=op,
        left=a,
        right=b,
        result=s,
        result_unit=unit,
        fraction=str(result),
        rounded=rounded,
        readings_version=RULES,
        message="仅复核原文数值和算式，研究条件的可比性由使用者判断。",
    )
