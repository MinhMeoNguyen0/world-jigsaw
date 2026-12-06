package com.worldjigsaw.chat;

import static org.junit.jupiter.api.Assertions.*;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpContext;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpPrincipal;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** Controlled transport failures exercise admission and cleanup without timing TCP buffers. */
class ChatStreamCapacityTest {
  private static final String SUBJECT = "12345678-1234-1234-1234-123456789abc";
  private final List<Exchange> exchanges = new ArrayList<>();
  private final ExecutorService workers = Executors.newVirtualThreadPerTaskExecutor();
  private ChatServer server;
  private Method handle;

  @BeforeEach
  void start() throws Exception {
    IdentityAdapter local = IdentityAdapter.local();
    server =
        new ChatServer(
            0,
            exchange -> {
              var identity = local.authenticate(exchange);
              String expiry = exchange.getRequestHeaders().getFirst("X-Test-Expiry");
              return expiry == null
                  ? identity
                  : new IdentityAdapter.Identity(
                      identity.subject(), identity.displayName(), Long.parseLong(expiry));
            },
            new ChatSettings(40, "15.1"));
    server.start();
    handle = ChatServer.class.getDeclaredMethod("handle", HttpExchange.class);
    handle.setAccessible(true);
  }

  @AfterEach
  void stop() throws Exception {
    for (var exchange : exchanges) exchange.disconnect();
    workers.shutdownNow();
    try {
      assertTrue(workers.awaitTermination(3, TimeUnit.SECONDS));
    } finally {
      server.close();
    }
  }

  @Test
  void concurrentAdmissionsShareSubjectLimitAndKeepGlobalLimit() throws Exception {
    CountDownLatch start = new CountDownLatch(1);
    List<Exchange> attempts = new ArrayList<>();
    for (int i = 0; i < 12; i++) {
      Exchange exchange = exchange(SUBJECT);
      attempts.add(exchange);
      exchange.task =
          workers.submit(() -> {
            start.await();
            handle.invoke(server, exchange);
            return null;
          });
    }
    start.countDown();
    int admitted = 0;
    for (var exchange : attempts) {
      assertTrue(exchange.headersSent.await(3, TimeUnit.SECONDS));
      if (exchange.status == 200) admitted++;
      else assertEquals(503, exchange.status);
    }
    assertEquals(3, admitted);
    assertGlobalCapacityAfterThreeStreams();
  }

  @Test
  void disconnectReleasesExactlyOneReservation() throws Exception {
    var first = open(SUBJECT);
    open(SUBJECT);
    open(SUBJECT);
    first.disconnect();
    first.task.get(3, TimeUnit.SECONDS);
    open(SUBJECT);
    assertStatus(exchange(SUBJECT), 503);
    assertGlobalCapacityAfterThreeStreams();
  }

  @Test
  void failedResponseHeadersReleaseReservation() throws Exception {
    open(SUBJECT);
    open(SUBJECT);
    var failed = exchange(SUBJECT);
    failed.failHeaders = true;
    launch(failed);
    failed.task.get(3, TimeUnit.SECONDS);
    open(SUBJECT);
    assertStatus(exchange(SUBJECT), 503);
    assertGlobalCapacityAfterThreeStreams();
  }

  @Test
  void failedExpirySchedulingReleasesReservation() throws Exception {
    open(SUBJECT);
    open(SUBJECT);
    // Reproduce the shutdown race after admission but before its expiry task is installed.
    var field = ChatServer.class.getDeclaredField("expiry");
    field.setAccessible(true);
    ((ScheduledExecutorService) field.get(server)).shutdownNow();
    var failed = exchange(SUBJECT);
    failed.request.set("X-Test-Expiry", Long.toString(Instant.now().getEpochSecond() + 60));
    assertStatus(failed, 500);
    failed.task.get(3, TimeUnit.SECONDS);
    open(SUBJECT);
    assertStatus(exchange(SUBJECT), 503);
    assertGlobalCapacityAfterThreeStreams();
  }

  @Test
  void expiryReleasesSubjectAndGlobalReservations() throws Exception {
    List<Exchange> expiring = new ArrayList<>();
    String expiry = Long.toString(Instant.now().getEpochSecond() + 2);
    for (int i = 0; i < 3; i++) {
      var exchange = exchange(SUBJECT);
      exchange.request.set("X-Test-Expiry", expiry);
      assertStatus(exchange, 200);
      expiring.add(exchange);
    }
    for (var exchange : expiring) exchange.task.get(4, TimeUnit.SECONDS);
    for (int i = 0; i < 3; i++) open(SUBJECT);
    assertStatus(exchange(SUBJECT), 503);
    assertGlobalCapacityAfterThreeStreams();
  }

  @Test
  void slowConsumerCleanupCannotReleaseReplacementReservations() throws Exception {
    List<Exchange> evicted = new ArrayList<>();
    for (int i = 0; i < 3; i++) {
      var exchange = exchange(SUBJECT);
      exchange.ignoreInterrupts = true;
      assertStatus(exchange, 200);
      evicted.add(exchange);
    }
    // Their transport writes remain stalled even after eviction interrupts them.
    for (int i = 0; i < 17; i++) {
      var message = exchange(SUBJECT);
      message.method = "POST";
      message.uri = URI.create("/api/v1/chat/messages");
      assertStatus(message, i < 16 ? 202 : 503);
    }
    for (int i = 0; i < 3; i++) open(SUBJECT);
    for (var exchange : evicted) {
      exchange.disconnect();
      exchange.task.get(3, TimeUnit.SECONDS);
    }
    assertStatus(exchange(SUBJECT), 503);
    assertGlobalCapacityAfterThreeStreams();
  }

  private void assertGlobalCapacityAfterThreeStreams() throws Exception {
    for (int i = 0; i < 13; i++) open(new UUID(0, i + 1).toString());
    assertStatus(exchange(new UUID(0, 100).toString()), 503);
  }

  private Exchange exchange(String subject) {
    Exchange exchange = new Exchange(subject);
    exchanges.add(exchange);
    return exchange;
  }

  private Exchange open(String subject) throws Exception {
    Exchange exchange = exchange(subject);
    assertStatus(exchange, 200);
    return exchange;
  }

  private void launch(Exchange exchange) {
    exchange.task =
        workers.submit(() -> {
          handle.invoke(server, exchange);
          return null;
        });
  }

  private void assertStatus(Exchange exchange, int status) throws Exception {
    launch(exchange);
    assertTrue(exchange.headersSent.await(3, TimeUnit.SECONDS));
    assertEquals(status, exchange.status);
    if (status == 200) assertTrue(exchange.writeStarted.await(3, TimeUnit.SECONDS));
    else exchange.task.get(3, TimeUnit.SECONDS);
  }

  private static final class Exchange extends HttpExchange {
    final Headers request = new Headers();
    final Headers response = new Headers();
    final CountDownLatch headersSent = new CountDownLatch(1);
    final CountDownLatch writeStarted = new CountDownLatch(1);
    final CountDownLatch disconnected = new CountDownLatch(1);
    URI uri = URI.create("/api/v1/chat/stream");
    String method = "GET";
    boolean failHeaders;
    boolean ignoreInterrupts;
    volatile int status;
    Future<?> task;

    Exchange(String subject) {
      request.set("Host", "127.0.0.1");
      request.set("X-Local-Subject", subject);
    }

    void disconnect() {
      disconnected.countDown();
    }

    @Override
    public Headers getRequestHeaders() {
      return request;
    }

    @Override
    public Headers getResponseHeaders() {
      return response;
    }

    @Override
    public URI getRequestURI() {
      return uri;
    }

    @Override
    public String getRequestMethod() {
      return method;
    }

    @Override
    public HttpContext getHttpContext() {
      return null;
    }

    @Override
    public void close() {
      disconnect();
    }

    @Override
    public InputStream getRequestBody() {
      return new ByteArrayInputStream(
          ("{\"schemaVersion\":1,\"messageId\":\"" + UUID.randomUUID() + "\",\"text\":\"hello\"}")
              .getBytes(StandardCharsets.UTF_8));
    }

    @Override
    public OutputStream getResponseBody() {
      return new OutputStream() {
        @Override
        public void write(int value) throws IOException {
          if (status != 200) return;
          writeStarted.countDown();
          while (disconnected.getCount() != 0) {
            try {
              if (!disconnected.await(10, TimeUnit.SECONDS)) throw new IOException("test deadline");
            } catch (InterruptedException interrupted) {
              if (!ignoreInterrupts) throw new IOException(interrupted);
            }
          }
          throw new IOException("disconnected");
        }
      };
    }

    @Override
    public void sendResponseHeaders(int status, long length) throws IOException {
      if (failHeaders) throw new IOException("failed response headers");
      this.status = status;
      headersSent.countDown();
    }

    @Override
    public InetSocketAddress getRemoteAddress() {
      return null;
    }

    @Override
    public int getResponseCode() {
      return status;
    }

    @Override
    public InetSocketAddress getLocalAddress() {
      return null;
    }

    @Override
    public String getProtocol() {
      return "HTTP/1.1";
    }

    @Override
    public Object getAttribute(String name) {
      return null;
    }

    @Override
    public void setAttribute(String name, Object value) {}

    @Override
    public void setStreams(InputStream in, OutputStream out) {}

    @Override
    public HttpPrincipal getPrincipal() {
      return null;
    }
  }
}
