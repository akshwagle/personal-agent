import CryptoKit
import Darwin
import Foundation
import Security

struct DesktopEndpoint: Decodable, Equatable, Sendable {
    let version: Int
    let browserPort: UInt16
    let port: UInt16
    let certificateSha256: String

    var originString: String { "https://127.0.0.1:\(port)" }
    var origin: URL { URL(string: originString + "/")! }
    var ownerSessionURL: URL { URL(string: originString + "/api/owner/session")! }

    static func load(directory: URL, browserPort: UInt16) -> DesktopEndpoint? {
        withOwnedDesktopDirectory(directory) { fd in
            guard let data = readOwnedFile(directory: fd, path: "desktop-endpoint.json", limit: 1024, mask: 0o077),
                  let endpoint = try? JSONDecoder().decode(Self.self, from: data), endpoint.version == 1,
                  endpoint.browserPort == browserPort, endpoint.port >= 1024, endpoint.port != browserPort,
                  isDesktopSecret(endpoint.certificateSha256) else { return nil }
            return endpoint
        }
    }

    func contains(_ url: URL) -> Bool {
        url.scheme == "https" && url.host == "127.0.0.1" && url.port == Int(port) && url.user == nil && url.password == nil
    }

    func credential(for challenge: URLAuthenticationChallenge) -> URLCredential? {
        let space = challenge.protectionSpace
        guard space.host == "127.0.0.1", space.port == Int(port), !space.isProxy(), challenge.previousFailureCount == 0,
              space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else { return nil }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02x", $0) }.joined()
        guard digest == certificateSha256,
              SecTrustSetAnchorCertificates(trust, [leaf] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, "127.0.0.1" as CFString)) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else { return nil }
        return URLCredential(trust: trust)
    }
}

private func withOwnedDesktopDirectory<T>(_ directory: URL, _ read: (Int32) -> T?) -> T? {
    let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { return nil }
    return read(fd)
}

func isDesktopSecret(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

private func desktopHex(_ value: some Sequence<UInt8>) -> String {
    value.map { String(format: "%02x", $0) }.joined()
}

func desktopMilliseconds() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000)
}

struct DesktopOwnerCredential: Decodable {
    private let version: Int
    let generation: String
    private let key: String

    static func load(directory: URL) -> Self? {
        withOwnedDesktopDirectory(directory) { fd in
            guard let data = readOwnedFile(directory: fd, path: ".dashboard-owner-session.json", limit: 512, mask: 0o077, mode: 0o600),
                  let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  Set(raw.keys) == ["version", "generation", "key"],
                  let value = try? JSONDecoder().decode(Self.self, from: data), value.version == 1,
                  isDesktopSecret(value.generation), isDesktopSecret(value.key) else { return nil }
            return value
        }
    }

    func requestBody(for endpoint: DesktopEndpoint) -> Data? {
        let chars = Array(key.utf8)
        let nibbles = chars.map { $0 < 58 ? $0 - 48 : $0 - 87 }
        let bytes = stride(from: 0, to: nibbles.count, by: 2).map { nibbles[$0] << 4 | nibbles[$0 + 1] }
        let signingKey = SymmetricKey(data: bytes)
        var random = [UInt8](repeating: 0, count: 32)
        guard random.withUnsafeMutableBytes({ SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) }) == errSecSuccess else { return nil }
        let nonce = desktopHex(random)
        let issuedAt = desktopMilliseconds()
        let expiresAt = issuedAt + 30_000
        let audience = "native"
        let origin = endpoint.originString
        let payload = ["personal-agent-dashboard-owner-v1", generation, audience, origin,
                       String(issuedAt), String(expiresAt), nonce].joined(separator: "\n")
        let mac = desktopHex(HMAC<SHA256>.authenticationCode(for: Data(payload.utf8), using: signingKey))
        let ticket: [String: Any] = ["version": 1, "generation": generation, "audience": audience, "origin": origin,
                                    "issuedAt": issuedAt, "expiresAt": expiresAt, "nonce": nonce, "mac": mac]
        return try? JSONSerialization.data(withJSONObject: ["ticket": ticket])
    }
}

func readOwnedFile(directory: Int32 = AT_FDCWD, path: String, limit: Int, mask: mode_t, mode: mode_t? = nil) -> Data? {
    let fd = openat(directory, path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == getuid(), info.st_nlink == 1,
          info.st_mode & mask == 0, mode == nil || info.st_mode & 0o7777 == mode,
          info.st_size > 0, info.st_size <= limit,
          let data = try? FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: limit + 1),
          data.count == info.st_size else { return nil }
    return data
}
