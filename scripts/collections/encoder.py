"""Developer-only, fixed 224px DINOv2-S reference. No remote model loading."""
from pathlib import Path
import hashlib
import os
import numpy as np

ROOT = Path.home() / ".cache/manorama-c1"
WEIGHTS = ROOT / "weights"
SHA = "ae1e99fcefd534ed978cdeb8326f08030c96e28b7a81ffcbc98a857c84d14be1"
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["USE_TF"] = "0"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"


def reference():
    import torch
    from transformers import Dinov2Model
    for name, digest in [("model.safetensors", SHA), ("config.json",
            "1809f83e3bdb1609a501a610ad4a742f4fd8ae44d72ca4aa0df52d1f2ac8628d")]:
        if hashlib.sha256((WEIGHTS / name).read_bytes()).hexdigest() != digest:
            raise ValueError("Unexpected model revision")
    net = Dinov2Model.from_pretrained(WEIGHTS, local_files_only=True,
                                     attn_implementation="eager").eval()
    # Fold interpolation once, not inside three different runtimes.
    emb = net.embeddings
    pos = emb.interpolate_pos_encoding(torch.zeros(1, 257, 384), 224, 224).detach()
    emb.position_embeddings = torch.nn.Parameter(pos, requires_grad=False)
    emb.interpolate_pos_encoding = lambda *args: emb.position_embeddings

    class Encoder(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.model = net

        def forward(self, x):
            return self.model(x, return_dict=False)[0][:, 0, :]

    return Encoder().eval()


def tensor(rgb):
    x = np.asarray(rgb, dtype=np.float32) / 255
    return ((x - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]).transpose(
        2, 0, 1)[None].astype(np.float32)


def lite(net, dest):
    # Explicit lowering avoids requiring a Linux-only converter on the Mac.
    import tensorflow as tf
    w = {k: v.detach().numpy() for k, v in net.model.named_parameters()}

    def linear(x, k):
        return x @ w[k+".weight"].T + w[k+".bias"]

    def norm(x, k):
        m, v = tf.nn.moments(x, [-1], keepdims=True)
        return (x - m) * tf.math.rsqrt(v + 1e-6) * w[k+".weight"] + w[k+".bias"]

    @tf.function(input_signature=[tf.TensorSpec([1, 3, 224, 224], tf.float32)])
    def graph(x):
        k = "embeddings.patch_embeddings.projection"
        x = tf.nn.conv2d(tf.transpose(x, [0, 2, 3, 1]),
                         w[k+".weight"].transpose(2, 3, 1, 0), 14, "VALID") + w[k+".bias"]
        x = tf.concat([w["embeddings.cls_token"], tf.reshape(x, [1, 256, 384])], 1)
        x += w["embeddings.position_embeddings"]
        for i in range(12):
            p = f"encoder.layer.{i}."
            z = norm(x, p+"norm1")
            q, k, v = [tf.transpose(tf.reshape(linear(z, p+"attention.attention."+a),
                        [1, 257, 6, 64]), [0, 2, 1, 3]) for a in ("query", "key", "value")]
            a = tf.nn.softmax(tf.matmul(q, k, transpose_b=True) / 8) @ v
            a = tf.reshape(tf.transpose(a, [0, 2, 1, 3]), [1, 257, 384])
            x += linear(a, p+"attention.output.dense") * w[p+"layer_scale1.lambda1"]
            h = tf.nn.gelu(linear(norm(x, p+"norm2"), p+"mlp.fc1"))
            x += linear(h, p+"mlp.fc2") * w[p+"layer_scale2.lambda1"]
        return norm(x[:, 0, :], "layernorm")

    c = tf.lite.TFLiteConverter.from_concrete_functions([graph.get_concrete_function()])
    c.optimizations = [tf.lite.Optimize.DEFAULT]
    c.target_spec.supported_types = [tf.float16]
    dest.write_bytes(c.convert())


def export():
    import torch
    import coremltools as ct
    import onnxruntime as ort
    from ai_edge_litert.interpreter import Interpreter
    model = reference()
    data = np.random.default_rng(27).normal(size=(32, 3, 224, 224)).astype("f")
    sample = torch.from_numpy(data[:1])
    apple, win, android = [ROOT / ("encoder."+s) for s in ("mlpackage", "onnx", "tflite")]
    with torch.no_grad():
        expected = model(torch.from_numpy(data)).numpy()
        trace = torch.jit.trace(model, sample, check_trace=False)
        cm = ct.convert(trace, inputs=[ct.TensorType(name="pixels", shape=sample.shape)],
                        convert_to="mlprogram", minimum_deployment_target=ct.target.iOS17)
        cm.save(str(apple))
        torch.onnx.export(model, sample, str(win), input_names=["pixels"], opset_version=17)
        lite(model, android)
    session = ort.InferenceSession(str(win), providers=["CPUExecutionProvider"])
    interpreter = Interpreter(model_path=str(android))
    interpreter.allocate_tensors()

    def mobile(x):
        interpreter.set_tensor(interpreter.get_input_details()[0]["index"], x)
        interpreter.invoke()
        return interpreter.get_tensor(interpreter.get_output_details()[0]["index"])

    def unit(x):
        return x / np.linalg.norm(x, axis=1, keepdims=True)

    for path, run in [(apple, lambda x: next(iter(cm.predict({"pixels": x}).values()))),
                      (win, lambda x: session.run(None, {"pixels": x})[0]), (android, mobile)]:
        got = unit(np.concatenate([run(x[None]) for x in data]))
        ref = unit(expected)
        def sets(x):
            return [set(row) for row in np.argsort(-(x @ x.T))[:, 1:21]]
        overlap = np.mean([len(a & b)/20 for a, b in zip(sets(ref), sets(got))])
        worst = (got * ref).sum(1).min()
        size = sum(p.stat().st_size for p in path.rglob("*") if p.is_file()) if path.is_dir() else path.stat().st_size
        print(path.name, size, "min cosine", worst, "mean top20 overlap", overlap, flush=True)
        if not (worst >= .995 and overlap >= .9):
            raise ValueError("Export parity failed")


if __name__ == "__main__":
    export()
