# Advice scoring review: example.txt

Written by claude-sonnet-5-5 on 2026-12-07T20:36:01+00:00. Sample plans use budget 10 on data/processed/eth_ethiopia_16ed9cfc/2026-12-07T203525Z.
Status: in use (used automatically, 2026-12-07T20:36:01+00:00).

## 1. Every district should receive at least one new facility.

Interpretation: Score is the share of districts that get at least one new facility. It is capped by what the budget allows, so it is divided by min(budget, number of districts).

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.800 |
| all in the most populated district | 0.200 |
| all in the least covered district | 0.200 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan['districts']
    n = len(ds)
    if n == 0:
        return 1.0
    achievable = min(max(plan['budget'], 0), n)
    if achievable == 0:
        return 0.0
    served = 0
    for d in ds:
        if d['new_facilities'] >= 1:
            served += 1
    return float(min(1.0, served / achievable))
```

## 2. Give priority to districts where less than 30% of the people are within reach of a facility.

Interpretation: Priority districts are those with coverage_before_pct below 30. Score is the share of them that receive at least one new facility, relative to the most the budget could cover. If there are no such districts the advice is trivially met (1.0).

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.000 |
| all in the least covered district | 1.000 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan['districts']
    pri = [d for d in ds if d['coverage_before_pct'] < 30.0]
    k = len(pri)
    if k == 0:
        return 1.0
    achievable = min(max(plan['budget'], 0), k)
    if achievable == 0:
        return 0.0
    served = 0
    for d in pri:
        if d['new_facilities'] >= 1:
            served += 1
    return float(min(1.0, served / achievable))
```

## 3. No single district should receive more than a third of the new facilities.

Interpretation: The limit per district is max(total/3, 1), so it stays feasible for tiny budgets. Score is 1 minus the share of facilities above that limit, summed over districts.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 1.000 |
| all in the most populated district | 0.433 |
| all in the least covered district | 0.433 |
| spread one by one, most populated first | 1.000 |
| by population | 1.000 |

```python
def score(plan):
    ds = plan['districts']
    total = 0
    for d in ds:
        total += d['new_facilities']
    if total <= 0:
        return 1.0
    limit = max(total / 3.0, 1.0)
    excess = 0.0
    for d in ds:
        if d['new_facilities'] > limit:
            excess += d['new_facilities'] - limit
    s = 1.0 - excess / total
    return float(max(0.0, min(1.0, s)))
```

## 4. Districts that have no existing facility should be served before others.

Interpretation: Districts with existing_facilities == 0 are the priority group. Score is the share of them that get a new facility, relative to the most the budget could cover. If there are none, it is trivially met (1.0).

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
    ds = plan['districts']
    pri = [d for d in ds if d['existing_facilities'] == 0]
    k = len(pri)
    if k == 0:
        return 1.0
    achievable = min(max(plan['budget'], 0), k)
    if achievable == 0:
        return 0.0
    served = 0
    for d in pri:
        if d['new_facilities'] >= 1:
            served += 1
    return float(min(1.0, served / achievable))
```

## 5. More populated districts should get more facilities than small ones.

Interpretation: Spearman rank correlation (average ranks for ties) between district population and new facilities, with negative values clipped to 0. If all districts get the same number, there is no differentiation and the score is 0.

Checks: passed

| Sample plan | Score |
|---|---|
| by uncovered population | 0.773 |
| all in the most populated district | 0.577 |
| all in the least covered district | 0.393 |
| spread one by one, most populated first | 0.732 |
| by population | 0.732 |

```python
def score(plan):
    ds = plan['districts']
    n = len(ds)
    if n < 2:
        return 1.0
    pops = [d['population'] for d in ds]
    news = [d['new_facilities'] for d in ds]
    def ranks(v):
        out = []
        for x in v:
            less = 0
            eq = 0
            for y in v:
                if y < x:
                    less += 1
                elif y == x:
                    eq += 1
            out.append(less + (eq + 1) / 2.0)
        return out
    rp = ranks(pops)
    rn = ranks(news)
    mp = sum(rp) / n
    mn = sum(rn) / n
    cov = 0.0
    vp = 0.0
    vn = 0.0
    for i in range(n):
        a = rp[i] - mp
        b = rn[i] - mn
        cov += a * b
        vp += a * a
        vn += b * b
    if vp <= 0 or vn <= 0:
        return 0.0
    r = cov / math.sqrt(vp * vn)
    return float(max(0.0, min(1.0, r)))
```

## 6. Prefer locations close to the main roads.

Interpretation: The plan has no information on roads or distances to them, so this cannot be scored.

Not measurable with the plan data: the planner reads it, it is not scored.
