use super::find_secret;

#[test]
fn finds_common_secrets() {
    assert_eq!(find_secret(&["key sk-", "ant-api03-abcdefghij0123456789xyz"].concat()), Some("an API key or token"));
    assert_eq!(find_secret("ghp_0123456789abcdefghijABCDEFGHIJ"), Some("an API key or token"));
    // Assembled at run time so secret scanners do not flag the synthetic key.
    assert_eq!(find_secret(&["AKIA", "ABCDEFGH12345678"].concat()), Some("an API key or token"));
    assert_eq!(find_secret("-----BEGIN OPENSSH PRIVATE KEY-----\nabc"), Some("a private key"));
    assert_eq!(find_secret("password: hunter22"), Some("a password or secret"));
    assert_eq!(find_secret("API_KEY=\"abc123def456\""), Some("a password or secret"));
    assert_eq!(find_secret("token eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4"), Some("a token"));
}

#[test]
fn allows_ordinary_prose() {
    assert_eq!(find_secret("Prefers a password manager over sticky notes."), None);
    assert_eq!(find_secret("password: use the manager"), None);
    assert_eq!(find_secret("Works on a task-management-application-for-teams project."), None);
    assert_eq!(find_secret("Risk-averse; asks before deleting."), None);
    assert_eq!(find_secret("Keeps the secret santa list."), None);
}
