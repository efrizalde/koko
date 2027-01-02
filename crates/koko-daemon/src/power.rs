//! Host power state for `settings.background.save_power_on_battery`.
//!
//! The probe is cheap and runs once per maintenance sweep; the result is
//! cached on `AppState` so RPC handlers never spawn a process for it.

/// Whether the host is drawing from a battery right now. `None` when the
/// platform does not expose it, or the probe fails.
pub fn on_battery() -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("pmset").args(["-g", "batt"]).output().ok()?;
        parse_pmset(&String::from_utf8_lossy(&output.stdout))
    }
    #[cfg(target_os = "linux")]
    {
        parse_sysfs("/sys/class/power_supply")
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// `pmset -g batt` opens with `Now drawing from 'Battery Power'` or `'AC Power'`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn parse_pmset(output: &str) -> Option<bool> {
    let first = output.lines().next()?;
    if first.contains("Battery Power") {
        Some(true)
    } else if first.contains("AC Power") {
        Some(false)
    } else {
        None
    }
}

/// On battery when at least one battery exists and no external supply is online.
///
/// The kernel names every charger kind a laptop can draw from, and only some
/// of them say `Mains`: a USB-C charger reports `USB_C` or `USB_PD`, older USB
/// charging ports report `USB_DCP`, `USB_CDP` or `USB_ACA`, and wireless pads
/// report `Wireless`. A supply scoped to a `Device` is a peripheral, such as
/// a wireless mouse battery or a tablet adapter, never the computer itself.
/// A missing scope still counts, as laptop batteries usually report none.
/// An empty removable battery bay still reports type `Battery`, with
/// `present` 0; only a battery that is actually in the machine counts.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_sysfs(root: &str) -> Option<bool> {
    let mut has_battery = false;
    let mut external_online = false;
    for entry in std::fs::read_dir(root).ok()?.flatten() {
        let read = |name: &str| std::fs::read_to_string(entry.path().join(name)).ok().map(|s| s.trim().to_string());
        if read("scope").as_deref() == Some("Device") {
            continue;
        }
        match read("type").as_deref() {
            Some("Battery") if read("present").as_deref() != Some("0") => has_battery = true,
            Some("Mains" | "USB" | "USB_DCP" | "USB_CDP" | "USB_ACA" | "USB_C" | "USB_PD" | "USB_PD_DRP" | "BrickID" | "Wireless")
                if read("online").as_deref() == Some("1") =>
            {
                external_online = true
            }
            _ => {}
        }
    }
    has_battery.then_some(!external_online)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pmset_first_line_names_the_source() {
        assert_eq!(parse_pmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=123)\t81%; discharging"), Some(true));
        assert_eq!(parse_pmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=123)\t100%; charged"), Some(false));
        assert_eq!(parse_pmset(""), None);
        assert_eq!(parse_pmset("something else"), None);
    }

    #[test]
    fn sysfs_needs_a_battery_and_no_live_mains() {
        let root = std::env::temp_dir().join(format!("koko-power-{}", uuid::Uuid::now_v7()));
        let supply = |name: &str, kind: &str, online: Option<&str>, scope: Option<&str>| {
            let dir = root.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("type"), kind).unwrap();
            match online {
                Some(online) => std::fs::write(dir.join("online"), online).unwrap(),
                None => {
                    let _ = std::fs::remove_file(dir.join("online"));
                }
            }
            match scope {
                Some(scope) => std::fs::write(dir.join("scope"), scope).unwrap(),
                None => {
                    let _ = std::fs::remove_file(dir.join("scope"));
                }
            }
        };
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(parse_sysfs(root.to_str().unwrap()), None, "no supplies at all");
        supply("AC", "Mains", Some("1"), None);
        assert_eq!(parse_sysfs(root.to_str().unwrap()), None, "a desktop has no battery");
        supply("BAT0", "Battery", None, None);
        assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(false), "plugged in");
        supply("AC", "Mains", Some("0"), None);
        assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(true), "unplugged");
        std::fs::write(root.join("BAT0").join("present"), "0").unwrap();
        assert_eq!(parse_sysfs(root.to_str().unwrap()), None, "an empty battery bay is not a battery");
        std::fs::write(root.join("BAT0").join("present"), "1").unwrap();
        assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(true), "a battery back in the bay counts again");
        for kind in ["USB", "USB_DCP", "USB_CDP", "USB_ACA", "USB_C", "USB_PD", "USB_PD_DRP", "BrickID", "Wireless"] {
            supply("PD", kind, Some("1"), None);
            assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(false), "an online {kind} charger is plugged in");
        }
        supply("PD", "USB_PD", Some("0"), None);
        assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(true), "an offline USB-C port is not a charger");
        supply("WACOM", "Mains", Some("1"), Some("Device"));
        assert_eq!(parse_sysfs(root.to_str().unwrap()), Some(true), "a peripheral adapter does not power the computer");
        supply("BAT0", "Battery", None, Some("Device"));
        assert_eq!(parse_sysfs(root.to_str().unwrap()), None, "a peripheral battery is not the computer battery");
        let _ = std::fs::remove_dir_all(&root);
    }
}
