package com.worldjigsaw.game;

import com.worldjigsaw.http.PublicOrigin;
import jakarta.servlet.http.HttpServletRequest;
import java.net.URI;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import org.springframework.stereotype.Component;

@Component
final class GameRequestOrigin {
  final Optional<PublicOrigin> publicOrigin = PublicOrigin.fromEnvironment(System.getenv());

  boolean allowsBrowser(HttpServletRequest request, boolean originRequired) {
    if (publicOrigin.isEmpty()) return !originRequired || localSameOrigin(request);
    return loopbackPeer(request)
        && publicOrigin
            .get()
            .allows(headers(request, "Host"), headers(request, "Origin"), originRequired);
  }

  boolean allowsIdentityLookup(HttpServletRequest request) {
    if (publicOrigin.isPresent()) {
      // Chat connects directly to this listener and copies only the session cookie.
      return loopbackPeer(request)
          && PublicOrigin.directLoopback(
              headers(request, "Host"), headers(request, "Origin"), request.getLocalPort());
    }
    String host = request.getServerName();
    return ("127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host))
        && (request.getHeader("Origin") == null || localSameOrigin(request));
  }

  private static boolean loopbackPeer(HttpServletRequest request) {
    return "127.0.0.1".equals(request.getRemoteAddr());
  }

  private static List<String> headers(HttpServletRequest request, String name) {
    return Collections.list(request.getHeaders(name));
  }

  private static boolean localSameOrigin(HttpServletRequest request) {
    String host = request.getServerName();
    if (!"127.0.0.1".equals(host) && !"localhost".equalsIgnoreCase(host)) return false;
    String value = request.getHeader("Origin");
    if (value == null || value.length() > 512) return false;
    try {
      URI origin = URI.create(value);
      int port =
          origin.getPort() < 0 ? ("https".equals(origin.getScheme()) ? 443 : 80) : origin.getPort();
      return origin.getScheme().equals(request.getScheme())
          && origin.getHost() != null
          && origin.getHost().equalsIgnoreCase(host)
          && port == request.getServerPort()
          && origin.getRawUserInfo() == null
          && origin.getRawQuery() == null
          && origin.getRawFragment() == null
          && (origin.getRawPath() == null || origin.getRawPath().isEmpty());
    } catch (IllegalArgumentException | NullPointerException e) {
      return false;
    }
  }
}
