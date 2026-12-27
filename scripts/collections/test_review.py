import json
from pathlib import Path
import tempfile
import unittest
import numpy as np
from PIL import Image
from review import run, score


class Journal(unittest.TestCase):
    def test_blind_review(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            photos, out = base/"photos", base/"marks"
            photos.mkdir()
            rng = np.random.default_rng(76)
            for i in range(38):
                pixels = rng.integers(0, 256, (128, 192, 3), dtype=np.uint8)
                Image.fromarray(pixels).save(photos/f"{i}.png")
            (photos/"outside.png").symlink_to(photos/"0.png")
            spec = dict(seeds=[f"{i}.png" for i in range(5)], reject=["5.png"],
                        bursts=[["0.png","6.png"], ["7.png","8.png"]], region=[0,0,.6,.6])
            run(photos, spec, out)
            page = (out/"review.html").read_text()
            self.assertNotIn("DINO", page)
            self.assertNotIn("Vision", page)
            self.assertNotIn("outside.png", page)
            self.assertIn("Related", page)
            report = json.loads((out/"orders.json").read_text())
            self.assertEqual(len(report["arms"]), 36)
            votes = {}
            for order in report["arms"].values():
                self.assertEqual(len(order), 30)
                self.assertFalse(set(report["items"][i] for i in order) &
                                 set(spec["seeds"]+["5.png","6.png"]))
                votes.update({str(i):"Keep" for i in order[:20]})
            choices = out/"choices.json"
            choices.write_text(json.dumps(dict(token=report["token"], votes=votes)))
            score(out,choices,{"10.png"})
            run(photos,spec,out)
            rerun = json.loads((out/"orders.json").read_text())
            self.assertEqual(report,rerun)
            (out/"prints.sqlite").write_bytes(b"broken cache"*50)
            run(photos,spec,out)
            self.assertEqual(report,json.loads((out/"orders.json").read_text()))
            (photos/"37.png").unlink()
            run(photos,spec,out)
            with self.assertRaises(ValueError):
                score(out,choices,set())


if __name__ == "__main__":
    unittest.main()
