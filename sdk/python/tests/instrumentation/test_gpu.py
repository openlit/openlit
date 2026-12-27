"""GPU metrics, with stand-ins for the drivers."""

import sys
from types import SimpleNamespace

import pytest
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader

from openlit.instrumentation.gpu import collect_gpu_metrics

MEMORY = SimpleNamespace(total=800, used=200, free=600)


def no_sensor(*_args):
    """Fail as a driver does for a part the card lacks."""
    raise RuntimeError("Not Supported")


NVIDIA = SimpleNamespace(
    NVML_TEMPERATURE_GPU=0,
    nvmlInit=lambda: None,
    nvmlDeviceGetCount=lambda: 2,
    nvmlDeviceGetHandleByIndex=lambda index: index,
    nvmlDeviceGetUUID=lambda gpu: f"GPU-{gpu}".encode(),
    nvmlDeviceGetName=lambda gpu: "H100",
    nvmlDeviceGetMemoryInfo=lambda gpu: MEMORY,
    nvmlDeviceGetTemperature=lambda gpu, kind: 60,
    nvmlDeviceGetFanSpeed=no_sensor,
    nvmlDeviceGetPowerUsage=lambda gpu: 250_000,
    nvmlDeviceGetUtilizationRates=lambda gpu: SimpleNamespace(gpu=50),
    nvmlDeviceGetEncoderUtilization=lambda gpu: (10, 0),
    nvmlDeviceGetDecoderUtilization=lambda gpu: (20, 0),
)
AMD = SimpleNamespace(
    AmdSmiMemoryType=SimpleNamespace(VRAM=0),
    AmdSmiTemperatureType=SimpleNamespace(EDGE=0),
    AmdSmiTemperatureMetric=SimpleNamespace(CURRENT=0),
    amdsmi_init=lambda: None,
    amdsmi_get_processor_handles=lambda: ["a"],
    amdsmi_get_gpu_device_uuid=lambda gpu: "amd-1",
    amdsmi_get_gpu_asic_info=lambda gpu: {"market_name": "MI300"},
    amdsmi_get_gpu_memory_total=lambda gpu, kind: 800,
    amdsmi_get_gpu_memory_usage=lambda gpu, kind: 200,
    amdsmi_get_temp_metric=lambda gpu, kind, metric: 60,
    amdsmi_get_gpu_fan_speed=lambda gpu, sensor: 51,
    amdsmi_get_gpu_fan_speed_max=lambda gpu, sensor: 255,
    amdsmi_get_power_info=lambda gpu: {"average_socket_power": "N/A"},
    amdsmi_get_gpu_activity=lambda gpu: {"gfx_activity": 50},
)


@pytest.fixture(name="collect")
def _collect(monkeypatch):
    """Return a function that reads every metric, given the drivers installed."""

    def collect(nvidia=None, amd=None):
        monkeypatch.setitem(sys.modules, "pynvml", nvidia)
        monkeypatch.setitem(sys.modules, "amdsmi", amd)
        reader = InMemoryMetricReader()
        found = collect_gpu_metrics(MeterProvider(metric_readers=[reader]))
        data = reader.get_metrics_data()
        return found, {
            metric.name: (metric.unit, metric.data.data_points)
            for resource in (data.resource_metrics if data else ())
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }

    return collect


def test_nvidia(collect):
    """Names and units are the conventions'; a missing sensor is left out."""
    _, metrics = collect(nvidia=NVIDIA)
    first = {
        (name, point.attributes.get("hw.gpu.task")): (unit, point.value)
        for name, (unit, points) in metrics.items()
        for point in points
        if point.attributes["hw.id"] == "GPU-0"
    }
    assert first == {
        ("hw.gpu.utilization", "general"): ("1", 0.5),
        ("hw.gpu.utilization", "encoder"): ("1", 0.1),
        ("hw.gpu.utilization", "decoder"): ("1", 0.2),
        ("hw.gpu.memory.limit", None): ("By", 800),
        ("hw.gpu.memory.usage", None): ("By", 200),
        ("hw.temperature", None): ("Cel", 60),
        ("hw.power", None): ("W", 250),
    }
    _, points = metrics["hw.power"]
    assert [point.attributes["hw.id"] for point in points] == ["GPU-0", "GPU-1"]
    assert dict(points[0].attributes) == {
        "hw.id": "GPU-0",
        "hw.name": "H100",
        "hw.type": "gpu",
        "hw.vendor": "NVIDIA",
    }


def test_amd(collect):
    """AMD cards give the same metrics."""
    _, metrics = collect(amd=AMD)
    assert {name: points[0].value for name, (_, points) in metrics.items()} == {
        "hw.gpu.utilization": 0.5,
        "hw.gpu.memory.limit": 800,
        "hw.gpu.memory.usage": 200,
        "hw.temperature": 60,
        "hw.fan.speed_ratio": 0.2,
    }


def test_no_gpu(collect):
    """Without a driver there is nothing to collect."""
    assert collect() == (False, {})
