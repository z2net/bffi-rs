#define _GNU_SOURCE
#include <sys/time.h>
#include <sys/wait.h>
#include <sys/resource.h>
#include <unistd.h>
#include <stdio.h>
#include <signal.h>
#include <stdlib.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
static volatile sig_atomic_t child=0,expired=0;
static void expire(int sig){expired=1;if(child>0)kill(child,SIGKILL);}
int main(void){
 char stem[128],role[32],name[32],phase[32],size[8],line[256],path[160];
 struct sigaction a={.sa_handler=expire};sigaction(SIGALRM,&a,0);
 puts("ready");fflush(stdout);
 while(scanf("%127s%31s%31s%31s%7s",stem,role,name,phase,size)==5){
  long rss=0,hwm=0;FILE*f=fopen("/proc/self/status","r");if(!f)return 2;
  while(fgets(line,sizeof line,f)){sscanf(line,"VmRSS: %ld",&rss);sscanf(line,"VmHWM: %ld",&hwm);}
  fclose(f);if(!rss||!hwm||rss>8192||hwm>8192)return 3;
  expired=0;struct itimerval timer={.it_value={14,900000}};setitimer(ITIMER_REAL,&timer,0);
  int pid=fork();if(pid<0)return 4;
  if(!pid){
   snprintf(path,sizeof path,"%s.out",stem);if(!freopen(path,"w",stdout))_exit(5);
   snprintf(path,sizeof path,"%s.err",stem);if(!freopen(path,"w",stderr))_exit(6);
   close(0);if(open("/dev/null",O_RDONLY)!=0)_exit(7);
   execl("/workspace/tools/bun-linux-x64/bun","/workspace/tools/bun-linux-x64/bun","--no-install","/workspace/evidence/worker.ts",role,name,phase,size,(char*)0);_exit(8);
  }
  child=pid;if(expired)kill(pid,SIGKILL);
  int status,w;struct rusage r;
  do{w=wait4(pid,&status,0,&r);}while(w<0&&errno==EINTR);
  ualarm(0,0);child=0;if(w!=pid)return 9;
  printf("%d %d %d %ld %ld %ld %ld %ld %ld %ld %ld %ld %d\n",pid,w,status,r.ru_maxrss,r.ru_utime.tv_sec*1000000+r.ru_utime.tv_usec,r.ru_stime.tv_sec*1000000+r.ru_stime.tv_usec,r.ru_nvcsw,r.ru_nivcsw,r.ru_minflt,r.ru_majflt,rss,hwm,expired);
  fflush(stdout);
 }
}
