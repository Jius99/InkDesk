$ErrorActionPreference = 'Stop'
# 只在内存中生成本机证书，不修改 Windows 的证书或信任列表。
$rsa = [System.Security.Cryptography.RSACng]::new(2048)

try {
    $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=InkDesk', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $cert = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddYears(10))
    [Console]::Write([Convert]::ToBase64String($cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, '')))
    $cert.Dispose()
} finally { $rsa.Dispose() }

