import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import pandas as pd

from ensembleci import features, history, publish


class ForecastTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.times = pd.date_range("2026-01-01", periods=30, freq="30min", tz="UTC")
        self.data = pd.DataFrame(dict(timestamp=self.times, carbon_intensity=range(30),
                                      mix_wind=range(30, 60)))
        self.csv = self.root / "data.csv"
        self.data.to_csv(self.csv, index=False)

    def test_no_lookahead(self):
        data = history(self.csv, self.times[25], 30)
        frame = features(data, 2, 30)
        self.assertEqual(frame.index[-1], self.times[25])
        self.assertEqual(frame.iloc[-1]["carbon_intensity_t-1"], 24)
        self.assertEqual(frame.iloc[-1]["wind_t-24"], 31)
        self.assertFalse(any(c.startswith("carbon_intensity_t+") for c in frame))

    def test_missing_measurements(self):
        self.data.drop(20).to_csv(self.csv, index=False)
        with self.assertRaisesRegex(ValueError, "Gap"):
            history(self.csv, self.times[25], 30)

    def test_export_and_staleness(self):
        data = history(self.csv, self.times[25], 30)
        frame = features(data, 2, 30)
        args = SimpleNamespace(model=self.root, grid="test", minutes=30, horizon=2,
                               output=self.root / "result.json")
        (self.root / "grid.json").write_text(json.dumps(dict(grid="test", minutes=30,
            horizon=2, features=list(frame), trained_through=self.times[24].isoformat())))
        predictor = SimpleNamespace(predict=lambda row: pd.DataFrame([[100, 55]]))
        publish(args, predictor, self.times[25], data, frame)
        self.assertEqual(json.loads(args.output.read_text())["ci"], [100, 100, 55, 55])
        with self.assertRaisesRegex(ValueError, "stale"):
            publish(args, predictor, self.times[27], data, frame)


if __name__ == "__main__":
    unittest.main()
