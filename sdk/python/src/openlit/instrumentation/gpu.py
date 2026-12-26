"""GPU metrics from NVIDIA (``pynvml``) and AMD (``amdsmi``) drivers.

Names and units are those of the OpenTelemetry hardware conventions, as in the
OpenLIT GPU collector.
"""

import logging
from collections.abc import Callable, Iterable, Mapping
from functools import partial
from importlib import import_module
from typing import Any, NamedTuple

from opentelemetry.metrics import CallbackOptions, Observation, get_meter
from opentelemetry.semconv._incubating.attributes import hw_attributes as HW
from opentelemetry.semconv._incubating.metrics import hw_metrics

logger = logging.getLogger(__name__)

_TASK = HW.HwGpuTaskValues


class _Vendor(NamedTuple):
    name: str
    module: str
    start: str
    devices: Callable[[Any], Iterable[Any]]
    describe: Callable[[Any, Any], dict[str, Any]]
    readings: Mapping[str, Callable[[Any, Any], float]]
    # The share of time spent on each kind of work.
    tasks: Mapping[_TASK, Callable[[Any, Any], float]]


def _text(value: Any) -> str:
    return value.decode() if isinstance(value, bytes) else str(value)


_NVIDIA = _Vendor(
    name="NVIDIA",
    module="pynvml",
    start="nvmlInit",
    devices=lambda nvml: map(
        nvml.nvmlDeviceGetHandleByIndex, range(nvml.nvmlDeviceGetCount())
    ),
    describe=lambda nvml, gpu: {
        HW.HW_ID: _text(nvml.nvmlDeviceGetUUID(gpu)),
        HW.HW_NAME: _text(nvml.nvmlDeviceGetName(gpu)),
    },
    readings={
        hw_metrics.HW_GPU_MEMORY_LIMIT: lambda nvml, gpu: (
            nvml.nvmlDeviceGetMemoryInfo(gpu).total
        ),
        hw_metrics.HW_GPU_MEMORY_USAGE: lambda nvml, gpu: (
            nvml.nvmlDeviceGetMemoryInfo(gpu).used
        ),
        hw_metrics.HW_TEMPERATURE: lambda nvml, gpu: nvml.nvmlDeviceGetTemperature(
            gpu, nvml.NVML_TEMPERATURE_GPU
        ),
        hw_metrics.HW_FAN_SPEED_RATIO: lambda nvml, gpu: (
            nvml.nvmlDeviceGetFanSpeed(gpu) / 100
        ),
        hw_metrics.HW_POWER: lambda nvml, gpu: nvml.nvmlDeviceGetPowerUsage(gpu) / 1000,
    },
    tasks={
        _TASK.GENERAL: lambda nvml, gpu: (
            nvml.nvmlDeviceGetUtilizationRates(gpu).gpu / 100
        ),
        _TASK.ENCODER: lambda nvml, gpu: (
            nvml.nvmlDeviceGetEncoderUtilization(gpu)[0] / 100
        ),
        _TASK.DECODER: lambda nvml, gpu: (
            nvml.nvmlDeviceGetDecoderUtilization(gpu)[0] / 100
        ),
    },
)

_AMD = _Vendor(
    name="AMD",
    module="amdsmi",
    start="amdsmi_init",
    devices=lambda smi: smi.amdsmi_get_processor_handles(),
    describe=lambda smi, gpu: {
        HW.HW_ID: _text(smi.amdsmi_get_gpu_device_uuid(gpu)),
        HW.HW_NAME: _text(smi.amdsmi_get_gpu_asic_info(gpu)["market_name"]),
    },
    readings={
        hw_metrics.HW_GPU_MEMORY_LIMIT: lambda smi, gpu: (
            smi.amdsmi_get_gpu_memory_total(gpu, smi.AmdSmiMemoryType.VRAM)
        ),
        hw_metrics.HW_GPU_MEMORY_USAGE: lambda smi, gpu: (
            smi.amdsmi_get_gpu_memory_usage(gpu, smi.AmdSmiMemoryType.VRAM)
        ),
        hw_metrics.HW_TEMPERATURE: lambda smi, gpu: smi.amdsmi_get_temp_metric(
            gpu,
            smi.AmdSmiTemperatureType.EDGE,
            smi.AmdSmiTemperatureMetric.CURRENT,
        ),
        hw_metrics.HW_FAN_SPEED_RATIO: lambda smi, gpu: (
            smi.amdsmi_get_gpu_fan_speed(gpu, 0)
            / smi.amdsmi_get_gpu_fan_speed_max(gpu, 0)
        ),
        # A driver that cannot tell gives "N/A".
        hw_metrics.HW_POWER: lambda smi, gpu: float(
            smi.amdsmi_get_power_info(gpu)["average_socket_power"]
        ),
    },
    tasks={
        _TASK.GENERAL: lambda smi, gpu: (
            float(smi.amdsmi_get_gpu_activity(gpu)["gfx_activity"]) / 100
        ),
    },
)


def collect_gpu_metrics(meter_provider: Any) -> bool:
    """Start reporting GPU metrics. Returns False when no GPU driver is found."""
    for vendor in (_NVIDIA, _AMD):
        try:
            driver = import_module(vendor.module)
            getattr(driver, vendor.start)()
        except Exception:  # pylint: disable=broad-except
            logger.debug("No GPU found through %s", vendor.module, exc_info=True)
            continue
        meter = get_meter("openlit.instrumentation.gpu", meter_provider=meter_provider)
        observe = partial(_observe, vendor, driver)
        hw_metrics.create_hw_gpu_utilization(
            meter,
            [
                partial(observe, read, {HW.HW_GPU_TASK: task.value})
                for task, read in vendor.tasks.items()
            ],
        )
        callbacks = {
            name: [partial(observe, read, {})] for name, read in vendor.readings.items()
        }
        for create, name in (
            (hw_metrics.create_hw_temperature, hw_metrics.HW_TEMPERATURE),
            (hw_metrics.create_hw_fan_speed_ratio, hw_metrics.HW_FAN_SPEED_RATIO),
            (hw_metrics.create_hw_power, hw_metrics.HW_POWER),
        ):
            create(meter, callbacks[name])
        # OpenTelemetry's helpers for these two only make counters to add to.
        for name in (hw_metrics.HW_GPU_MEMORY_LIMIT, hw_metrics.HW_GPU_MEMORY_USAGE):
            meter.create_observable_up_down_counter(name, callbacks[name], unit="By")
        return True
    logger.info("No GPU found; not collecting GPU metrics")
    return False


def _observe(
    vendor: _Vendor,
    driver: Any,
    read: Callable[[Any, Any], float],
    attributes: Mapping[str, Any],
    _options: CallbackOptions,
) -> Iterable[Observation]:
    for index, gpu in enumerate(vendor.devices(driver)):
        try:
            identity = {
                HW.HW_TYPE: HW.HwTypeValues.GPU.value,
                HW.HW_VENDOR: vendor.name,
                **vendor.describe(driver, gpu),
            }
            yield Observation(read(driver, gpu), {**identity, **attributes})
        except Exception:  # pylint: disable=broad-except
            # Many cards lack a fan, an encoder or a power sensor.
            logger.debug("Could not read a metric of GPU %d", index, exc_info=True)
