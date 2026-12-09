# Advice scoring review: advanced.txt

Written by claude-sonnet-5-5 on 2026-12-08T15:16:52+00:00. Sample plans use budget 10 on data/processed/eth_ethiopia_b23d35b4/2026-12-08T151510Z.
Status: in use (used automatically, 2026-12-08T15:16:52+00:00).

## 1. Every district where less than half of the people are within reach today should receive at least two new facilities.

Interpretation: Districts with coverage_before_pct below 50 are the target group. Each gets credit min(new,2)/2, and the score is the mean over the group. If no district is in the group the score is 1.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.333 |
| all in the most populated district | 0.000 |
| all in the least covered district | 0.333 |
| spread one by one, most populated first | 0.000 |
| by population | 0.000 |

```python
def score(plan):
    ds = plan["districts"]
    t = [d for d in ds if d["coverage_before_pct"] < 50]
    if not t:
        return 1.0
    s = 0.0
    for d in t:
        s += min(d["new_facilities"], 2) / 2.0
    return s / len(t)
```

## 2. Districts that already have more than 80% of their people within reach should receive at most one new facility.

Interpretation: Districts with coverage_before_pct above 80 should get 0 or 1 new facilities. Each extra facility beyond one costs a third of that district's credit, and the score is the mean over these districts. If there are none the score is 1.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.875 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 1.000 |
| by population | 0.917 |

```python
def score(plan):
    ds = plan["districts"]
    t = [d for d in ds if d["coverage_before_pct"] > 80]
    if not t:
        return 1.0
    s = 0.0
    for d in t:
        n = d["new_facilities"]
        if n <= 1:
            s += 1.0
        else:
            s += max(0.0, 1.0 - (n - 1) / 3.0)
    return s / len(t)
```

## 3. The district with the lowest coverage today should end with more new facilities than any other district.

Interpretation: The district with the lowest coverage_before_pct must have strictly more new facilities than every other district. A tie for the maximum gives at most 0.5, and a lower count gives less.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.250 |
| all in the most populated district | 0.000 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 0.000 |
| by population | 0.000 |

```python
def score(plan):
    ds = plan["districts"]
    if not ds:
        return 0.0
    low = ds[0]
    for d in ds:
        if d["coverage_before_pct"] < low["coverage_before_pct"]:
            low = d
    others = [d["new_facilities"] for d in ds if d is not low]
    m = max(others) if others else 0
    n = low["new_facilities"]
    if n > m:
        return 1.0
    return 0.5 * n / (m + 1.0)
```

## 4. No district should receive more than a quarter of all new facilities.

Interpretation: The cap is 25% of all new facilities placed. The score falls in proportion to the total number of facilities above the cap across districts, and is 0 if nothing is placed.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.133 |
| all in the least covered district | 0.133 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan["districts"]
    tot = sum(d["new_facilities"] for d in ds)
    if tot <= 0:
        return 0.0
    cap = 0.25 * tot
    excess = 0.0
    for d in ds:
        excess += max(0.0, d["new_facilities"] - cap)
    return max(0.0, min(1.0, 1.0 - excess / (0.75 * tot)))
```

## 5. New facilities should be spread in proportion to the number of people not yet within reach in each district, not the total population.

Interpretation: Unmet need is population minus covered_before. The score is 1 minus the total variation distance between each district's share of new facilities and its share of unmet need.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.834 |
| all in the most populated district | 0.110 |
| all in the least covered district | 0.188 |
| spread one by one, most populated first | 0.736 |
| by population | 0.561 |

```python
def score(plan):
    ds = plan["districts"]
    tu = 0.0
    tn = 0.0
    for d in ds:
        tu += max(0, d["population"] - d["covered_before"])
        tn += d["new_facilities"]
    if tu <= 0 or tn <= 0:
        return 0.0
    tv = 0.0
    for d in ds:
        u = max(0, d["population"] - d["covered_before"]) / tu
        n = d["new_facilities"] / tn
        tv += abs(u - n)
    tv = 0.5 * tv
    return max(0.0, min(1.0, 1.0 - tv))
```

## 6. A district with fewer than three existing facilities should be treated as underserved and get at least one new facility, whatever its coverage.

Interpretation: Districts with existing_facilities below 3 should each get at least one new facility. The score is the share that do. If no district has fewer than three existing facilities the score is 1.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.500 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 0.500 |
| by population | 0.500 |

```python
def score(plan):
    ds = plan["districts"]
    t = [d for d in ds if d["existing_facilities"] < 3]
    if not t:
        return 1.0
    ok = sum(1 for d in t if d["new_facilities"] >= 1)
    return ok / float(len(t))
```

## 7. Prefer raising the worst-off district: after placement, the lowest district coverage should be as high as possible, even at some cost to the total.

Interpretation: A maximin criterion. The score is the lowest coverage_after_pct across districts divided by 100, so a higher minimum scores higher.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.085 |
| all in the most populated district | 0.085 |
| all in the least covered district | 0.199 |
| spread one by one, most populated first | 0.085 |
| by population | 0.085 |

```python
def score(plan):
    ds = plan["districts"]
    if not ds:
        return 0.0
    m = min(d["coverage_after_pct"] for d in ds)
    return max(0.0, min(1.0, m / 100.0))
```

## 8. No district should end below 60% of its people within reach.

Interpretation: The score is the share of districts whose coverage_after_pct is at least 60.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.786 |
| all in the most populated district | 0.786 |
| all in the least covered district | 0.857 |
| spread one by one, most populated first | 0.786 |
| by population | 0.786 |

```python
def score(plan):
    ds = plan["districts"]
    if not ds:
        return 0.0
    ok = sum(1 for d in ds if d["coverage_after_pct"] >= 60)
    return ok / float(len(ds))
```

## 9. Large districts (over 250,000 people) should get at least twice as many new facilities as small ones (under 120,000 people).

Interpretation: Compare the mean number of new facilities per large district with the mean per small district. The score is min(1, ratio/2). If either group is empty the score is 1. If small districts get none and large ones get some the score is 1. If both get none the score is 0.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.333 |
| all in the most populated district | 1.000 |
| all in the least covered district | 0.000 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan["districts"]
    L = [d["new_facilities"] for d in ds if d["population"] > 250000]
    S = [d["new_facilities"] for d in ds if d["population"] < 120000]
    if not L or not S:
        return 1.0
    ml = sum(L) / float(len(L))
    ms = sum(S) / float(len(S))
    if ms <= 0:
        return 1.0 if ml > 0 else 0.0
    return max(0.0, min(1.0, (ml / ms) / 2.0))
```

## 10. The two districts with the most people not yet within reach are the regional priorities: together they should receive at least a third of the new facilities.

Interpretation: Unmet people are population minus covered_before. Take the two districts with the largest unmet number. The score is min(1, their share of new facilities divided by 1/3).

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.600 |
| all in the most populated district | 0.300 |
| all in the least covered district | 0.300 |
| spread one by one, most populated first | 0.600 |
| by population | 0.600 |

```python
def score(plan):
    ds = plan["districts"]
    tot = sum(d["new_facilities"] for d in ds)
    if tot <= 0 or not ds:
        return 0.0
    srt = sorted(ds, key=lambda d: d["population"] - d["covered_before"], reverse=True)
    top = srt[:2]
    got = sum(d["new_facilities"] for d in top)
    share = got / float(tot)
    return max(0.0, min(1.0, share * 3.0))
```

## 11. Avoid giving new facilities to a district whose coverage would rise by less than 2 percentage points from them; put them where they change more.

Interpretation: For each district receiving facilities, the gain is coverage_after_pct minus coverage_before_pct. The score is the share of new facilities, weighted by count, that go to districts with a gain of at least 2 points. If nothing is placed the score is 0.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.900 |
| all in the most populated district | 0.100 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 0.700 |
| by population | 0.600 |

```python
def score(plan):
    ds = plan["districts"]
    tot = sum(d["new_facilities"] for d in ds)
    if tot <= 0:
        return 0.0
    good = 0.0
    for d in ds:
        if d["new_facilities"] > 0:
            gain = d["coverage_after_pct"] - d["coverage_before_pct"]
            if gain >= 2.0:
                good += d["new_facilities"]
    return good / float(tot)
```

## 12. Districts on the border of the area are reached from neighbouring regions too, so give them lower priority than central districts.

Interpretation: Border districts are those with fully_inside false, central ones are fully_inside true. Lower priority means fewer new facilities per district on average. The score is 1 if border mean is below central mean. Otherwise it is 0.5*central/border, so equal means give 0.5. If either group is empty the score is 1.

Checks: passed
Warning: gives the same score (1.000) to every sample plan

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 1.000 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan["districts"]
    b = [d["new_facilities"] for d in ds if not d["fully_inside"]]
    c = [d["new_facilities"] for d in ds if d["fully_inside"]]
    if not b or not c:
        return 1.0
    mb = sum(b) / float(len(b))
    mc = sum(c) / float(len(c))
    if mb < mc:
        return 1.0
    if mb <= 0:
        return 0.5
    return max(0.0, min(1.0, 0.5 * mc / mb))
```

## 13. Health posts are cheaper to staff in district towns, so prefer sites near existing facilities over remote sites.

Interpretation: The plan only gives facility counts per district, not site locations or distances to existing facilities. The algorithm picks the sites inside each district, so this cannot be scored.

Not measurable with the plan data: the planner reads it, it is not scored.
