"""TOML configuration loader and validation for cluster-usage."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
import os
from pathlib import Path
import re
import tomllib
import unicodedata
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_SAFE_USER_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._-]*$")

DEFAULT_PALETTE: tuple[str, ...] = (
    "#0F766E",
    "#B45309",
    "#2563EB",
    "#7C3AED",
    "#DC2626",
    "#0284C7",
    "#059669",
    "#9333EA",
)

_ALLOWED_TOP_KEYS = frozenset({"timezone", "su_unit", "clusters"})
_ALLOWED_CLUSTER_KEYS = frozenset(
    {
        "name",
        "label",
        "site",
        "ssh_alias",
        "user",
        "account",
        "timezone",
        "color",
        "requires_mfa",
        "shared_nodes",
        "su_allocation",
        "su_allocation_expires",
        "su_rate_by_partition",
        "default_su_rate",
        "gpus_per_node_by_partition",
        "shards_per_gpu",
    }
)


class ConfigError(Exception):
    """Raised when configuration cannot be found, parsed, or validated."""


@dataclass(frozen=True)
class ClusterSpec:
    name: str
    label: str
    site: str
    ssh_alias: str
    user: str
    account: str
    timezone: str
    color: str
    requires_mfa: bool = False
    shared_nodes: bool = False
    su_allocation: float | None = None
    su_allocation_expires: str | None = None
    su_rate_by_partition: dict[str, float] = field(default_factory=dict)
    default_su_rate: float | None = None
    gpus_per_node_by_partition: dict[str, float] = field(default_factory=dict)
    shards_per_gpu: int = 128


@dataclass(frozen=True)
class AppConfig:
    clusters: tuple[ClusterSpec, ...]
    timezone: str = "UTC"
    su_unit: str = "SU"

    @property
    def cluster_by_name(self) -> dict[str, ClusterSpec]:
        return {c.name: c for c in self.clusters}

    @property
    def cluster_order(self) -> tuple[str, ...]:
        return tuple(c.name for c in self.clusters)


def xdg_config_path(env: Mapping[str, str] | None = None) -> Path:
    effective = os.environ if env is None else env
    if explicit := effective.get("CLUSTER_USAGE_CONFIG"):
        return Path(explicit).expanduser()
    if xdg := effective.get("XDG_CONFIG_HOME"):
        return Path(xdg).expanduser() / "cluster-usage" / "config.toml"
    return Path.home() / ".config" / "cluster-usage" / "config.toml"


def xdg_data_dir(env: Mapping[str, str] | None = None) -> Path:
    effective = os.environ if env is None else env
    if xdg := effective.get("XDG_DATA_HOME"):
        return Path(xdg).expanduser() / "cluster-usage"
    return Path.home() / ".local" / "share" / "cluster-usage"


def default_db_path(env: Mapping[str, str] | None = None) -> Path:
    return xdg_data_dir(env) / "usage.db"


def default_html_path(env: Mapping[str, str] | None = None) -> Path:
    return xdg_data_dir(env) / "cluster_usage.html"


def validate_safe_token(value: object, *, field_name: str) -> str:
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{field_name} must be a non-empty string")
    if value.startswith("-"):
        raise ConfigError(f"{field_name} {value!r} must not start with '-'")
    if "," in value:
        raise ConfigError(f"{field_name} {value!r} must not contain commas")
    if any(ch.isspace() or unicodedata.category(ch).startswith("C") for ch in value):
        raise ConfigError(f"{field_name} {value!r} must not contain whitespace or control characters")
    return value


def _validate_tz(value: object, *, field_name: str) -> str:
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{field_name} must be an IANA timezone string")
    try:
        ZoneInfo(value)
    except ZoneInfoNotFoundError as exc:
        raise ConfigError(f"{field_name} has unknown timezone {value!r}") from exc
    return value


def _validate_rate_map(raw: object, *, field_name: str) -> dict[str, float]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ConfigError(f"{field_name} must be a table of partition = number")
    out: dict[str, float] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not k.strip():
            raise ConfigError(f"{field_name} keys must be non-empty strings")
        if isinstance(v, bool) or not isinstance(v, (int, float)) or float(v) < 0:
            raise ConfigError(f"{field_name}.{k} must be a non-negative number")
        out[k.strip().lower()] = float(v)
    return out


def _optional_nonneg_float(raw: object, *, field_name: str) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or float(raw) < 0:
        raise ConfigError(f"{field_name} must be a non-negative number")
    return float(raw)


def load_config(config_path: Path | None = None, env: Mapping[str, str] | None = None) -> AppConfig:
    path = Path(config_path).expanduser() if config_path is not None else xdg_config_path(env)
    try:
        with path.open("rb") as fh:
            data = tomllib.load(fh)
    except FileNotFoundError as exc:
        raise ConfigError(
            f"Configuration file not found: {path}\n"
            f"Create it from examples/config.toml or pass --config PATH."
        ) from exc
    except OSError as exc:
        raise ConfigError(f"Cannot read configuration file {path}: {exc.strerror or exc}") from exc
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        raise ConfigError(f"Malformed configuration file {path}: {exc}") from exc

    unknown_top = sorted(set(data) - _ALLOWED_TOP_KEYS)
    if unknown_top:
        raise ConfigError(f"Unknown top-level key(s) in {path}: {', '.join(unknown_top)}")

    top_tz = _validate_tz(data.get("timezone", "UTC"), field_name="timezone")
    su_unit = data.get("su_unit", "SU")
    if not isinstance(su_unit, str) or not su_unit.strip():
        raise ConfigError("su_unit must be a non-empty string")

    raw_clusters = data.get("clusters")
    if not isinstance(raw_clusters, list) or not raw_clusters:
        raise ConfigError(f"{path} must define at least one [[clusters]] entry")

    specs: list[ClusterSpec] = []
    seen: set[str] = set()
    for idx, item in enumerate(raw_clusters):
        prefix = f"clusters[{idx}]"
        if not isinstance(item, dict):
            raise ConfigError(f"{prefix} in {path} must be a table")
        unknown_keys = sorted(set(item) - _ALLOWED_CLUSTER_KEYS)
        if unknown_keys:
            raise ConfigError(f"Unknown key(s) in {prefix} of {path}: {', '.join(unknown_keys)}")
        if "name" not in item:
            raise ConfigError(f"{prefix} in {path} is missing required key 'name'")
        if "user" not in item:
            raise ConfigError(f"{prefix} in {path} is missing required key 'user'")

        name = validate_safe_token(item["name"], field_name=f"{prefix}.name").lower()
        if name in seen:
            raise ConfigError(f"Duplicate cluster name {name!r} in {path}")
        seen.add(name)

        ssh_alias = validate_safe_token(
            item.get("ssh_alias", name),
            field_name=f"{prefix}.ssh_alias",
        )
        user = validate_safe_token(item["user"], field_name=f"{prefix}.user")
        if not _SAFE_USER_RE.match(user):
            raise ConfigError(
                f"{prefix}.user {user!r} must contain only letters, digits, '.', '_', or '-'"
            )
        label = str(item.get("label", name)).strip() or name
        site = str(item.get("site", "")).strip()
        account = str(item.get("account", "")).strip()
        tz = _validate_tz(item.get("timezone", top_tz), field_name=f"{prefix}.timezone")
        color = str(item.get("color", DEFAULT_PALETTE[idx % len(DEFAULT_PALETTE)])).strip()

        requires_mfa = item.get("requires_mfa", False)
        if not isinstance(requires_mfa, bool):
            raise ConfigError(f"{prefix}.requires_mfa must be a boolean")
        shared_nodes = item.get("shared_nodes", False)
        if not isinstance(shared_nodes, bool):
            raise ConfigError(f"{prefix}.shared_nodes must be a boolean")

        su_allocation = _optional_nonneg_float(
            item.get("su_allocation"),
            field_name=f"{prefix}.su_allocation",
        )
        su_allocation_expires = item.get("su_allocation_expires")
        if su_allocation_expires is not None and not isinstance(su_allocation_expires, str):
            raise ConfigError(f"{prefix}.su_allocation_expires must be a string")

        su_rates = _validate_rate_map(
            item.get("su_rate_by_partition"),
            field_name=f"{prefix}.su_rate_by_partition",
        )
        default_su_rate = _optional_nonneg_float(
            item.get("default_su_rate"),
            field_name=f"{prefix}.default_su_rate",
        )
        gpu_rates = _validate_rate_map(
            item.get("gpus_per_node_by_partition"),
            field_name=f"{prefix}.gpus_per_node_by_partition",
        )

        shards_per_gpu = item.get("shards_per_gpu", 128)
        if isinstance(shards_per_gpu, bool) or not isinstance(shards_per_gpu, int) or shards_per_gpu <= 0:
            raise ConfigError(f"{prefix}.shards_per_gpu must be a positive integer")

        specs.append(
            ClusterSpec(
                name=name,
                label=label,
                site=site,
                ssh_alias=ssh_alias,
                user=user,
                account=account,
                timezone=tz,
                color=color,
                requires_mfa=requires_mfa,
                shared_nodes=shared_nodes,
                su_allocation=su_allocation,
                su_allocation_expires=su_allocation_expires,
                su_rate_by_partition=su_rates,
                default_su_rate=default_su_rate,
                gpus_per_node_by_partition=gpu_rates,
                shards_per_gpu=shards_per_gpu,
            )
        )

    return AppConfig(clusters=tuple(specs), timezone=top_tz, su_unit=su_unit.strip())
