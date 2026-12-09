# Advice scoring review: advanced.txt

Written by claude-sonnet-5-5 on 2026-12-08T14:52:36+00:00. Sample plans use budget 10 on data/processed/eth_ethiopia_4108af8c/2026-12-08T130727Z.
Status: in use (used automatically, 2026-12-08T14:52:36+00:00).

## 1. Every district where less than half of the people are within reach today should receive at least two new facilities.

Interpretation: Districts with coverage_before_pct below 50 are the target group. Each earns min(new,2)/2, and the score is the average over the group (1.0 if the group is empty).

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
    ds = plan.get('districts', [])
    t = [d for d in ds if d['coverage_before_pct'] < 50]
    if not t:
        return 1.0
    return sum(min(d['new_facilities'], 2) / 2.0 for d in t) / len(t)
```

## 2. Districts that already have more than 80% of their people within reach should receive at most one new facility.

Interpretation: Districts with coverage_before_pct above 80 are the target group. A district with 1 or fewer new facilities scores 1, and one with more scores 1/new. The score is the average over the group (1.0 if the group is empty).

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
    ds = plan.get('districts', [])
    t = [d for d in ds if d['coverage_before_pct'] > 80]
    if not t:
        return 1.0
    s = 0.0
    for d in t:
        n = d['new_facilities']
        s += 1.0 if n <= 1 else 1.0 / n
    return s / len(t)
```

## 3. The district with the lowest coverage today should end with more new facilities than any other district.

Interpretation: The district with the lowest coverage_before_pct must have strictly more new facilities than every other district. A tie for the maximum earns 0.5. Otherwise it gets partial credit in proportion to how close it comes.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.500 |
| all in the most populated district | 0.000 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 0.000 |
| by population | 0.000 |

```python
def score(plan):
    ds = plan.get('districts', [])
    if not ds:
        return 0.0
    i = 0
    for j in range(len(ds)):
        if ds[j]['coverage_before_pct'] < ds[i]['coverage_before_pct']:
            i = j
    l = ds[i]['new_facilities']
    others = [d['new_facilities'] for j, d in enumerate(ds) if j != i]
    if not others:
        return 1.0 if l > 0 else 0.0
    m = max(others)
    if l > m:
        return 1.0
    if l == m:
        return 0.5 if l > 0 else 0.0
    return 0.4 * l / (m + 1.0)
```

## 4. No district should receive more than a quarter of all new facilities.

Interpretation: The largest share of new facilities in any one district should be at most 25%. A larger share loses credit linearly, reaching 0 when one district takes everything.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.000 |
| all in the least covered district | 0.133 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan.get('districts', [])
    tot = sum(d['new_facilities'] for d in ds)
    if tot <= 0:
        return 1.0
    mx = max(d['new_facilities'] for d in ds) / float(tot)
    if mx <= 0.25:
        return 1.0
    return max(0.0, 1.0 - (mx - 0.25) / 0.75)
```

## 5. New facilities should be spread in proportion to the number of people not yet within reach in each district, not the total population.

Interpretation: Compare each district's share of new facilities with its share of unserved people (population minus covered_before). The score is 1 minus the total variation distance between the two distributions.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.629 |
| all in the most populated district | 0.140 |
| all in the least covered district | 0.171 |
| spread one by one, most populated first | 0.346 |
| by population | 0.346 |

```python
def score(plan):
    ds = plan.get('districts', [])
    tot = sum(d['new_facilities'] for d in ds)
    un = [max(0, d['population'] - d['covered_before']) for d in ds]
    tu = sum(un)
    if tot <= 0 or tu <= 0:
        return 0.0
    diff = 0.0
    for d, u in zip(ds, un):
        diff += abs(d['new_facilities'] / float(tot) - u / float(tu))
    return max(0.0, min(1.0, 1.0 - 0.5 * diff))
```

## 6. A district with fewer than three existing facilities should be treated as underserved and get at least one new facility, whatever its coverage.

Interpretation: Districts with existing_facilities below 3 are the target group, and the score is the share of them that get at least one new facility (1.0 if there are none).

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
    ds = plan.get('districts', [])
    t = [d for d in ds if d['existing_facilities'] < 3]
    if not t:
        return 1.0
    return sum(1.0 for d in t if d['new_facilities'] >= 1) / len(t)
```

## 7. Prefer raising the worst-off district: after placement, the lowest district coverage should be as high as possible, even at some cost to the total.

Interpretation: The score is the share of the gap to 100% that is closed for the minimum district coverage: (min_after - min_before) / (100 - min_before), clamped to 0..1.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.263 |
| all in the most populated district | 0.095 |
| all in the least covered district | 0.095 |
| spread one by one, most populated first | 0.000 |
| by population | 0.000 |

```python
def score(plan):
    ds = plan.get('districts', [])
    if not ds:
        return 0.0
    mb = min(d['coverage_before_pct'] for d in ds)
    ma = min(d['coverage_after_pct'] for d in ds)
    if mb >= 100:
        return 1.0
    v = (ma - mb) / (100.0 - mb)
    return max(0.0, min(1.0, v))
```

## 8. No district should end below 60% of its people within reach.

Interpretation: Each district earns min(1, coverage_after_pct/60), so those below 60% get partial credit. The score is the average over districts.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.998 |
| all in the least covered district | 0.996 |
| spread one by one, most populated first | 0.991 |
| by population | 0.991 |

```python
def score(plan):
    ds = plan.get('districts', [])
    if not ds:
        return 0.0
    return sum(min(1.0, d['coverage_after_pct'] / 60.0) for d in ds) / len(ds)
```

## 9. Large districts (over 250,000 people) should get at least twice as many new facilities as small ones (under 120,000 people).

Interpretation: Compare the average new facilities per large district with the average per small district. The score is min(1, ratio/2). If small districts get none, it is 1 when large ones get some and 0 otherwise. If either group is missing, the score is 1.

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
    ds = plan.get('districts', [])
    L = [d['new_facilities'] for d in ds if d['population'] > 250000]
    S = [d['new_facilities'] for d in ds if d['population'] < 120000]
    if not L or not S:
        return 1.0
    al = sum(L) / float(len(L))
    a_s = sum(S) / float(len(S))
    if a_s == 0:
        return 1.0 if al > 0 else 0.0
    return max(0.0, min(1.0, (al / a_s) / 2.0))
```

## 10. Seweyna and Hawi Gudina are the regional priorities: together they should receive at least a third of the new facilities.

Interpretation: Find the districts whose names contain 'seweyna' or 'hawi gudina' (case-insensitive). The score is min(1, their share of new facilities / (1/3)). It is 0 if they are absent or nothing is allocated.

Checks: passed
Warning: gives the same score (0.000) to every sample plan

| Sample plan | Score |
|---|---|
| by uncovered population | 0.000 |
| all in the most populated district | 0.000 |
| all in the least covered district | 0.000 |
| spread one by one, most populated first | 0.000 |
| by population | 0.000 |

```python
def score(plan):
    ds = plan.get('districts', [])
    tot = sum(d['new_facilities'] for d in ds)
    if tot <= 0:
        return 0.0
    s = 0
    for d in ds:
        nm = str(d['name']).lower()
        if 'seweyna' in nm or 'hawi gudina' in nm:
            s += d['new_facilities']
    share = s / float(tot)
    return max(0.0, min(1.0, share * 3.0))
```

## 11. Avoid giving new facilities to a district whose coverage would rise by less than 2 percentage points from them; put them where they change more.

Interpretation: Gain is coverage_after_pct minus coverage_before_pct. The score is the share of all new facilities placed in districts whose gain is at least 2 points. A district with no new facilities does not count against the plan.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 1.000 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 0.500 |
| by population | 0.500 |

```python
def score(plan):
    ds = plan.get('districts', [])
    tot = sum(d['new_facilities'] for d in ds)
    if tot <= 0:
        return 1.0
    good = 0
    for d in ds:
        if d['new_facilities'] > 0 and d['coverage_after_pct'] - d['coverage_before_pct'] >= 2.0:
            good += d['new_facilities']
    return good / float(tot)
```

## 12. Districts on the border of the area are reached from neighbouring regions too, so give them lower priority than central districts.

Interpretation: Border districts are those with fully_inside False, and central ones have it True. The score compares average new facilities per district: 0.5 + 0.5*(central - border)/(central + border). It is 0.5 if both averages are equal, and 1.0 if there are no border districts.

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
    ds = plan.get('districts', [])
    B = [d['new_facilities'] for d in ds if not d['fully_inside']]
    C = [d['new_facilities'] for d in ds if d['fully_inside']]
    if not B:
        return 1.0
    if not C:
        return 0.5
    b = sum(B) / float(len(B))
    c = sum(C) / float(len(C))
    if b + c == 0:
        return 0.5
    return max(0.0, min(1.0, 0.5 + 0.5 * (c - b) / (c + b)))
```

## 13. Health posts are cheaper to staff in district towns, so prefer sites near existing facilities over remote sites.

Interpretation: The advice concerns exact site locations within a district, such as distance to existing facilities or towns. The plan only has district-level counts, so it cannot be scored.

Not measurable with the plan data: the planner reads it, it is not scored.
