//! Command-line options: `--install-path`, `-InstallPath` and `--InstallPath` are one option.

use std::{collections::HashMap, path::PathBuf};

/// `--install-path`, `-InstallPath` and `--InstallPath` are the same option.
fn normalise(name: &str) -> Option<String> {
    let trimmed = name.strip_prefix("--").or_else(|| name.strip_prefix('-'))?;
    (!trimmed.is_empty()).then(|| trimmed.replace('-', "").to_ascii_lowercase())
}

pub struct Arguments {
    values: HashMap<String, String>,
    flags: Vec<String>,
}

impl Arguments {
    pub fn parse(arguments: impl IntoIterator<Item = String>, switches: &[&str]) -> Result<Self, String> {
        let mut values = HashMap::new();
        let mut flags = Vec::new();
        let mut iterator = arguments.into_iter();
        while let Some(argument) = iterator.next() {
            let Some(name) = normalise(&argument) else { return Err(format!("Unexpected argument '{argument}'.")) };
            if switches.contains(&name.as_str()) {
                flags.push(name);
                continue;
            }
            let value = iterator.next().ok_or_else(|| format!("Missing value for '{argument}'."))?;
            values.insert(name, value);
        }
        Ok(Self { values, flags })
    }

    pub fn value(&self, name: &str) -> Option<&str> {
        self.values.get(name).map(String::as_str)
    }

    pub fn path(&self, name: &str) -> Result<PathBuf, String> {
        self.value(name).filter(|value| !value.is_empty()).map(PathBuf::from).ok_or_else(|| format!("Missing --{name}."))
    }

    pub fn flag(&self, name: &str) -> bool {
        self.flags.iter().any(|flag| flag == name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_accept_both_styles() {
        let parsed = Arguments::parse(
            ["-InstallPath", "C:\\A", "--target-version", "1.2.3", "-NonInteractive", "--force-close"].map(String::from),
            &["noninteractive", "forceclose"],
        )
        .unwrap();
        assert_eq!(parsed.value("installpath"), Some("C:\\A"));
        assert_eq!(parsed.value("targetversion"), Some("1.2.3"));
        assert!(parsed.flag("noninteractive") && parsed.flag("forceclose"));
        assert!(Arguments::parse(["value".to_string()], &[]).is_err());
    }
}
