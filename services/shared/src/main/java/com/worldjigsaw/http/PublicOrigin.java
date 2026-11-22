package com.worldjigsaw.http;

import java.net.URI;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;

/** The browser's HTTPS origin as seen at the gateway. Never derive it from proxy headers. */
public final class PublicOrigin {
  private final String authority;
  private final boolean defaultPort;

  private PublicOrigin(String authority, boolean defaultPort) {
    this.authority = authority;
    this.defaultPort = defaultPort;
  }

  public static Optional<PublicOrigin> fromEnvironment(Map<String, String> env) {
    String value = env.get("WJ_PUBLIC_ORIGIN");
    if (value == null) return Optional.empty();
    URI uri;
    try {
      uri = URI.create(value);
    } catch (IllegalArgumentException ex) {
      throw invalid();
    }
    String host = uri.getHost();
    int port = uri.getPort();
    if (!"https".equalsIgnoreCase(uri.getScheme())
        || host == null
        || host.contains("%")
        || port == 0
        || port > 65535
        || !uri.getRawAuthority().equals(host + (port == -1 ? "" : ":" + port))
        || !uri.getRawPath().isEmpty()
        || uri.getRawQuery() != null
        || uri.getRawFragment() != null) throw invalid();
    boolean defaultPort = port == -1 || port == 443;
    String authority = host.toLowerCase(Locale.ROOT) + (defaultPort ? "" : ":" + port);
    return Optional.of(new PublicOrigin(authority, defaultPort));
  }

  private static IllegalArgumentException invalid() {
    return new IllegalArgumentException("WJ_PUBLIC_ORIGIN must be a single HTTPS origin");
  }

  public String serialized() {
    return "https://" + authority;
  }

  /** Direct HTTP requests from chat or a health probe. Caller also verifies the transport peer. */
  public static boolean directLoopback(List<String> hosts, List<String> origins, int localPort) {
    return origins.isEmpty()
        && hosts.size() == 1
        && (hosts.getFirst().equals("127.0.0.1:" + localPort)
            || (localPort == 80 && hosts.getFirst().equals("127.0.0.1")));
  }

  /** A browser can omit Origin on a same-origin GET, including an SSE subscription. */
  public boolean allows(List<String> hosts, List<String> origins, boolean originRequired) {
    if (hosts.size() != 1) return false;
    String host = hosts.getFirst();
    if (!authority.equalsIgnoreCase(host)
        && !(defaultPort && (authority + ":443").equalsIgnoreCase(host))) return false;
    return origins.isEmpty()
        ? !originRequired
        : origins.size() == 1 && serialized().equals(origins.getFirst());
  }
}
