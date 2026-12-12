// Keycloak container health check (ADR-0030). The management port serves HTTPS
// like every other port, and the image has no curl, so this probe uses the JDK
// that ships with Keycloak: `java HealthCheck.java <url> <ca.pem>`.
// Exit 0 when the readiness endpoint answers 200 with "UP", 1 otherwise.
import java.io.FileInputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.time.Duration;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManagerFactory;

public class HealthCheck {
  public static void main(String[] args) {
    try {
      KeyStore trust = KeyStore.getInstance(KeyStore.getDefaultType());
      trust.load(null, null);
      try (FileInputStream in = new FileInputStream(args[1])) {
        trust.setCertificateEntry("ca", CertificateFactory.getInstance("X.509").generateCertificate(in));
      }
      TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
      tmf.init(trust);
      SSLContext tls = SSLContext.getInstance("TLSv1.3");
      tls.init(null, tmf.getTrustManagers(), null);
      HttpClient client = HttpClient.newBuilder().sslContext(tls).connectTimeout(Duration.ofSeconds(3)).build();
      HttpResponse<String> res = client.send(
          HttpRequest.newBuilder(URI.create(args[0])).timeout(Duration.ofSeconds(3)).build(),
          HttpResponse.BodyHandlers.ofString());
      System.exit(res.statusCode() == 200 && res.body().contains("\"UP\"") ? 0 : 1);
    } catch (Exception e) {
      System.err.println("health check failed: " + e);
      System.exit(1);
    }
  }
}
