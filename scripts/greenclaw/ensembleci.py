"""Fit and run the original EnsembleCI multi-output predictor on rolling grid data."""
import argparse
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import time
import urllib.request

import numpy as np
import pandas as pd


def british_history(now):
    """Only use completed periods with measured intensity and matching fuel shares."""
    begin = (now - pd.Timedelta(days=5)).strftime("%Y-%m-%dT%H:%MZ")
    end = now.strftime("%Y-%m-%dT%H:%MZ")

    def get(kind):
        url = f"https://api.carbonintensity.org.uk/{kind}/{begin}/{end}"
        with urllib.request.urlopen(url, timeout=20) as response:
            return json.load(response)["data"]

    intensity = {r["from"]: r["intensity"]["actual"] for r in get("intensity")}
    rows = []
    for period in get("generation"):
        start = period["from"]
        if intensity.get(start) is None or pd.Timestamp(period["to"]) > now:
            continue
        mix = {m["fuel"]: m["perc"] for m in period["generationmix"]}
        rows.append(dict(timestamp=start, carbon_intensity=intensity[start], **mix))
    return pd.DataFrame(rows)


def history(source, now, minutes):
    data = british_history(now) if source == "gb" else pd.read_csv(source)
    data.index = pd.to_datetime(data.pop("timestamp"), utc=True)
    data = data.sort_index()
    if not data.index.is_unique:
        raise ValueError("Duplicate grid timestamps")
    # Timestamps mark the beginning of a measurement, never use unfinished rows.
    delta = pd.Timedelta(minutes=minutes)
    data = data[data.index + delta <= now]
    if len(data) < 24 or (data.index.floor(delta) != data.index).any():
        raise ValueError("Need aligned measurements and at least 24 complete observations")
    data = data.asfreq(delta).apply(pd.to_numeric, errors="raise")
    if data.carbon_intensity.lt(0).any() or np.isinf(data.to_numpy()).any():
        raise ValueError("Invalid measurements")
    if data.carbon_intensity.tail(24).isna().any():
        raise ValueError("Gap in the live measurement window")
    return data.rename(columns=lambda c: c.removeprefix("mix_"))


def features(data, horizon, minutes, weather=None):
    # EnsembleCI first-day layout: 24 observations of intensity and generation,
    # followed by known calendar features and optional ex-ante weather forecasts.
    dt = pd.Timedelta(minutes=minutes)
    data = data.reindex(data.index.append(pd.DatetimeIndex([data.index[-1] + dt])))
    cols = {f"{c}_t-{lag}": data[c].shift(lag) for lag in range(24, 0, -1) for c in data}
    for lead in range(horizon):
        t = data.index + lead * dt
        angle = (t.hour + t.minute / 60) * math.tau / 24
        year = t.asi8 / 1e9 * math.tau / (365.25 * 86400)
        values = dict(hour_sin=np.sin(angle), hour_cos=np.cos(angle), month_sin=np.sin(year),
                      month_cos=np.cos(year), weekend=t.weekday)
        if weather is not None:
            for col in weather:
                values[col] = weather[col].reindex(t).to_numpy()
        cols.update({f"{c}_t+{lead}": v for c, v in values.items()})
    return pd.DataFrame(cols, index=data.index).iloc[24:]


def train(predictor, data, x, args):
    labels = [f"carbon_intensity_t+{i}" for i in range(args.horizon)]
    y = pd.DataFrame({key: data.carbon_intensity.shift(-i) for i, key in enumerate(labels)})
    rows = x.join(y).dropna(subset=labels + [f"carbon_intensity_t-{i}" for i in range(1, 25)])
    if len(rows) < 50:
        raise ValueError("Need at least 50 complete training windows")
    if args.model.exists():
        raise ValueError("Choose a new model directory for training")
    model = predictor(labels=labels, path=str(args.model), problem_types=["regression"]*len(labels),
                      eval_metrics=["mean_absolute_percentage_error"]*len(labels))
    if args.quick:
        model.fit(rows, hyperparameters={"RF": {"n_estimators": 16}}, num_cpus=2, verbosity=0)
    else:
        model.fit(rows, hyperparameters={"GBM": {}, "FASTAI": {}, "CAT": {}},
                  hyperparameter_tune_kwargs="auto")
    metadata = dict(grid=args.grid, minutes=args.minutes, horizon=args.horizon, fields=list(data),
                    trained_through=data.index[-1].isoformat(), features=list(x))
    (args.model / "grid.json").write_text(json.dumps(metadata))
    return model


def publish(args, model, now, data, x):
    schema = json.loads((args.model / "grid.json").read_text())
    if (args.grid, args.minutes, args.horizon) != (schema["grid"], schema["minutes"], schema["horizon"]):
        raise ValueError("Wrong grid, cadence or horizon for this model")
    if data.index[-1] < pd.Timestamp(schema["trained_through"]):
        raise ValueError("Cannot backtest before the training cutoff")
    start = x.index[-1]
    if now >= start + pd.Timedelta(minutes=args.minutes * args.horizon):
        raise ValueError("Forecast would already be stale")
    row = x.loc[[start], schema["features"]]
    if row.filter(regex=r"^forecast_").isna().any().any():
        raise ValueError("Incomplete weather forecast")
    values = model.predict(row).iloc[0].tolist()
    if len(values) != args.horizon or not all(math.isfinite(v) for v in values):
        raise ValueError("Invalid EnsembleCI prediction")
    ci = [max(0, float(v)) for v in values for _ in range(args.minutes // 15)]
    doc = dict(id=args.grid, start=start.isoformat(), ci=ci, source="EnsembleCI")
    with tempfile.NamedTemporaryFile(mode="w", dir=args.output.parent, delete=False) as stream:
        json.dump(doc, stream, allow_nan=False)
    os.replace(stream.name, args.output)
    print(f"Published {len(ci)} slots from {start} to {args.output}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("history", help="CSV or gb for automatic GB telemetry")
    parser.add_argument("grid")
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", type=Path, required=True, help="Trusted EnsembleCI checkout")
    parser.add_argument("--minutes", type=int, choices=[15, 30, 60], default=15)
    parser.add_argument("--horizon", type=int, default=24, help="Number of output periods")
    parser.add_argument("--weather", type=Path, help="UTC timestamp and forecast_* columns")
    parser.add_argument("--as-of", help="UTC cutoff for offline evaluation")
    parser.add_argument("--train", action="store_true")
    parser.add_argument("--quick", action="store_true", help="Use RF only for smoke tests")
    parser.add_argument("--watch", action="store_true")
    args = parser.parse_args()
    if args.history == "gb" and (args.grid != "GB" or args.minutes != 30):
        parser.error("Use gb GB with --minutes 30")
    if not 2 <= args.horizon <= 96 or (args.watch and args.as_of):
        parser.error("Use 2–96 output periods and a live cutoff for --watch")
    args.model = args.model.resolve()
    sys.path.insert(0, str(args.source.resolve() / "src"))
    from MultilabelPredictor import MultilabelPredictor

    model = None if args.train else MultilabelPredictor.load(str(args.model))
    while True:
        now = pd.to_datetime(args.as_of, utc=True) if args.as_of else pd.Timestamp.now("UTC")
        try:
            data = history(args.history, now, args.minutes)
            if model is not None:
                data = data.tail(24)
            weather = None
            if args.weather:
                weather = pd.read_csv(args.weather)
                weather.index = pd.to_datetime(weather.pop("timestamp"), utc=True)
                if not all(c.startswith("forecast_") for c in weather):
                    raise ValueError("Weather fields must be forecasts")
            x = features(data, args.horizon, args.minutes, weather)
            if model is None:
                model = train(MultilabelPredictor, data, x, args)
            publish(args, model, now, data, x)
        except (OSError, ValueError, KeyError) as error:
            if not args.watch or model is None:
                raise
            print(f"Keeping previous snapshot: {error}", file=sys.stderr)
        if not args.watch:
            break
        time.sleep(max(1, 900 - time.time() % 900))


if __name__ == "__main__":
    main()
